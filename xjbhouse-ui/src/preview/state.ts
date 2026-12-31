import type { BridgeDongle, BridgeHopChannel, DeviceTypeEntry, ExternalSpaceCalibStatus, FacePluginBundleState, FaceTrackingConfig, FaceTuningParams, FirmwareScanUsb, InstallerStatus, JobStatus, SavedSpaceCalibConfig, SpaceCalibManual, TelemetryLog, TelemetryState } from '../types';

export function popcount16(mask: number): number {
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
      autoDropCount: idx === 1 ? 1 : idx === 6 ? 4 : idx === 7 ? 2 : idx === 12 ? 3 : 0,
      autoDropSec: idx === 1 ? 6 : idx === 6 ? 26 : idx === 7 ? 12 : idx === 12 ? 18 : 0,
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

export interface MockFlashJobStep {
  progress: number;
  statusText: string;
  log?: string;
}

export interface MockFlashJobRuntime {
  steps: MockFlashJobStep[];
  stepIndex: number;
  ok: boolean;
  error: string;
  finalStatusText: string;
  finalLogs: string[];
  wiredChecks?: JobStatus['wiredChecks'];
  onFinish?: () => void;
  snapshot: JobStatus;
}

export interface WebPreviewState {
  dongle: BridgeDongle;
  extraDongles: BridgeDongle[];
  wiredPair: string[];
  runningRuntimes: string[];
  installer: InstallerStatus;
  deviceTypes: DeviceTypeEntry[];
  logs: TelemetryLog[];
  usbScan: FirmwareScanUsb;
  mockJob: MockFlashJobRuntime | null;
  wiredFlashAttempts: number;
  extCalib: ExternalSpaceCalibStatus;
  savedSpaceCalib: SavedSpaceCalibConfig;
  savedFaceTracking: FaceTrackingConfig;
  facePlugins: FacePluginBundleState;
  telemetry: TelemetryState;
}

export const webEventListeners = new Map<string, Set<(payload: unknown) => void>>();

export function emitWebEvent(name: string, payload: unknown): void {
  const set = webEventListeners.get(name);
  if (!set) return;
  set.forEach((fn) => fn(payload));
}

let webPreviewState: WebPreviewState | null = null;

export function getWebPreviewState(): WebPreviewState {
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
  const defaultFaceTuning: FaceTuningParams = {
    eyeSmoothing: 0.25,
    faceSmoothing: 0.12,
    blinkSensitivity: 1.0,
    gazeScaleX: 1.0,
    gazeScaleY: 1.0,
    gazeOffsetY: 0.0,
    jawGain: 1.0,
    mouthGain: 1.0,
    browGain: 1.0,
    cheekGain: 1.0,
    tongueGain: 1.0,
    deadband: 0.005,
    regionEyeGaze: true,
    regionEyeLid: true,
    regionBrow: true,
    regionCheek: true,
    regionMouth: true,
    regionTongue: true,
    shapeRanges: {},
  };
  const defaultFaceConfig: FaceTrackingConfig = {
    enabled: true,
    eyeEnabled: true,
    faceEnabled: true,
    sourceMode: 'auto',
    eyeSource: 'auto',
    faceSource: 'auto',
    oscOutHost: '127.0.0.1',
    oscOutPort: 9000,
    steamLinkPort: 9015,
    picoPort: 29765,
    customOscInPort: 9025,
    liveLinkPort: 11111,
    meowFacePort: 21412,
    babblePort: 8888,
    customOscAllowLan: false,
    sendVrcNativeEye: true,
    autoCloseOnOffHead: true,
    binaryEncoding: true,
    usePerAvatarConfig: true,
    paused: false,
    maxSendHz: 90,
    globalTuning: { ...defaultFaceTuning },
    avatarOverrides: {},
    customRules: [
      {
        id: 'demo_ear_perk',
        packName: '萌宠耳朵联动包',
        sourceParam: 'BrowInnerUpLeft',
        targetAddress: '/avatar/parameters/EarPerk',
        scale: 1.2,
        offset: 0,
        clampMin: 0,
        clampMax: 1,
        invert: false,
        asBool: false,
        boolThreshold: 0.5,
        enabled: true,
      },
    ],
  };
  const primaryDongle: BridgeDongle = {
      serial: 'DML-35A8C012',
      open: true,
      error: '',
      firmware: 0x0036,
      boardId: 1,
      boardName: 'Holyiot 21017',
      bootloader: 'nordic_dfu',
      bank: 1,
      slotCount: 10,
      uptimeMs: 428_000,
      joined: 4,
      paired: 5,
      pairing: false,
      pairTarget: -1,
      pairUntil: 0,
      kBytesPerSec: 36.8,
      currentChannel: 49,
      joinsHeard: 4,
      hopLossSamples: 640,
      channelMask: 0xffbf,
      homeMask: 0xffff,
      haveHome: true,
      savedHomeMask: 0xffff,
      haveSavedHome: true,
      haveHopTuning: true,
      hopTuningSaved: true,
      hopAutoDropNow: 1,
      hopAutoDropTotal: 10,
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
      relaying: true,
      satMask: 1,
      satSynced: true,
      satMainRssi: -58,
      relaySats: [
        {
          id: 0,
          enabled: true,
          asksPerSec: 85,
          srepsPerSec: 84,
          acceptedPerSec: 42,
          msSinceSrep: 12,
          autoSerial: 'DML-REP001A2',
          autoHardwareId: '35A81002C01201A2',
          autoFirmware: 0x0036,
          autoBoard: 1,
          autoBoardName: 'Holyiot 21017',
          autoState: 2,
          hearsMainRssi: -58,
          heardRssi: -56,
          packagedFirmware: 0x0038,
          updateAvailable: true,
        },
        {
          id: 1,
          enabled: false,
          asksPerSec: 0,
          srepsPerSec: 0,
          acceptedPerSec: 0,
          msSinceSrep: 0,
          autoSerial: '',
          autoFirmware: 0,
          hearsMainRssi: 0,
          heardRssi: 0,
          packagedFirmware: 0,
          updateAvailable: false,
        },
      ],
      update: {
        packaged: 0x0038,
        packagedExt: 2,
        ext: 1,
        available: true,
        blocked: '',
      },
      repeaterEnabled: true,
      autoRepeater: true,
      xjbFlashSupported: true,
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
          radio: 0x6a00002d,
          storedRadio: 0x6a00002d,
          radioPackaged: 0x6a00002d,
          radioUpdate: false,
          radioIncompatible: false,
          battery: 88,
          charging: false,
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
          relayPerSec: 14,
          relaySharePct: 6,
          relayRssi: -64,
          radio: 0x6a00002c,
          storedRadio: 0x6a00002c,
          radioPackaged: 0x6a00002d,
          radioUpdate: true,
          radioIncompatible: false,
          battery: 64,
          charging: false,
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
          relayPerSec: 28,
          relaySharePct: 12,
          relayRssi: -62,
          radio: 0x6a000029,
          storedRadio: 0x6a000029,
          radioPackaged: 0x6a00002d,
          radioUpdate: true,
          radioIncompatible: true,
          battery: 23,
          charging: true,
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
          radio: 0x6a00002d,
          storedRadio: 0x6a00002d,
          radioPackaged: 0x6a00002d,
          radioUpdate: false,
          radioIncompatible: false,
          battery: 88,
          charging: false,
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
        ...[5, 6, 7, 8, 9].map((slot) => ({
          slot,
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
        })),
      ],
  };

  const searchParams =
    typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : null;
  const isOutdatedMock = searchParams?.get('outdated') === '1';
  const isConflictsMock = searchParams?.get('conflicts') === '1';
  const isOfflineMock = searchParams?.get('offline') === '1';
  const nowSec = Date.now() / 1000;

  webPreviewState = {
    dongle: primaryDongle,
    extraDongles: [],
    wiredPair: [],
    runningRuntimes: isOfflineMock ? [] : ['vrserver.exe', 'vrmonitor.exe', 'steam.exe'],
    installer: {
      product: 'XJBHouse',
      version: '1.3.8-web',
      steamvrRoot: 'C:\\Program Files (x86)\\Steam\\steamapps\\common\\SteamVR',
      steamvrSaved: true,
      steamvrValid: true,
      driverFound: true,
      installed: true,
      installedVersion: isOutdatedMock ? '1.3.0' : '1.3.8',
      driverOutdated: isOutdatedMock,
      buildTime: 0,
      hasStockBackup: true,
      replaced: false,
      packageHasDriver: true,
      deviceAccessInstalled: true,
      runningRuntimes: ['vrserver.exe', 'vrmonitor.exe', 'steam.exe'],
      dataDir: 'C:\\Users\\demo\\AppData\\Local\\XJBHouse',
    },
    deviceTypes: [
      {
        serial: 'LHR-9A120001',
        pid: 0x2015,
        hwid: 0x0900000d,
        modelName: 'VIVE Tracker 3.0',
        kind: 'tracker',
        error: '',
      },
      {
        serial: 'LHR-4B7A3AB9',
        pid: 0x2300,
        hwid: 0x0900000a,
        modelName: 'Valve Index Controller',
        kind: 'controller',
        error: '',
      },
    ],
    logs: [
      {
        type: 'log',
        t: nowSec - 48,
        level: 'info',
        serial: 'XJBHouse',
        text: 'Web 交互预览模式已就绪（全部窗口与弹窗均使用模拟设备数据）',
      },
      {
        type: 'log',
        t: nowSec - 41,
        level: 'info',
        serial: 'RM-8F24A1',
        text: '房间几何已收敛：2 台 LH2 基站在线，settleSigma = 1.2 mm',
      },
      {
        type: 'log',
        t: nowSec - 33,
        level: 'info',
        serial: 'DML-35A8C012',
        text: 'Doorman 接收器已连接（Holyiot 21017 · FW 0x0034 · 4/5 槽位活跃）',
      },
      {
        type: 'log',
        t: nowSec - 24,
        level: 'warn',
        serial: 'LHR-9A120002',
        text: '追踪器电量偏低 (16%)，建议尽快充电',
      },
      {
        type: 'log',
        t: nowSec - 17,
        level: 'warn',
        serial: 'LHR-9A120003',
        text: '槽位 S2 无线电版本 0x6A000029 低于推荐版本，可在「设备」页点击升级',
      },
      {
        type: 'log',
        t: nowSec - 10,
        level: 'info',
        serial: 'SpaceCalib',
        text: '连续校准已对齐（Quest 3 ↔ LHR-9A120001，实时偏差 1.4 mm）',
      },
      {
        type: 'log',
        t: nowSec - 4,
        level: 'debug',
        serial: 'FaceTrack',
        text: 'OSCQuery 已匹配 Karin · FT v2 共 62/74 参数，输出 89.4 Hz',
      },
    ],
    mockJob: null,
    wiredFlashAttempts: 0,
    usbScan: {
      busy: false,
      packagedDongleVersion: 0x0038,
      hasLhbsImage: true,
      hasStockBaseImage: true,
      boards: [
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
      ],
      wiredDevices: [
        {
          serial: 'LHR-FF105001',
          pid: 0x2012,
          hwid: 0x81010500,
          modelName: 'VIVE Controller',
          known: true,
          family: 'tracker10',
          hasOurImage: true,
          hasStockImage: true,
          bootloader: false,
          radioVersion: 0,
          isDoormanRadio: false,
          packagedRadioVersion: 0x0a00001f,
          radioNeedsUpdate: false,
        },
        {
          serial: 'LHR-4B7A3AB9',
          pid: 0x2300,
          hwid: 0x110f0009,
          modelName: 'Valve Index Controller',
          known: true,
          family: 'newer',
          hasOurImage: true,
          hasStockImage: true,
          bootloader: false,
          radioVersion: 1562882729,
          isDoormanRadio: false,
          packagedRadioVersion: 0x6a00002e,
          radioNeedsUpdate: false,
        },
        {
          serial: 'LHR-6C912D40',
          pid: 0x2300,
          hwid: 0x84020109,
          modelName: 'VIVE Tracker 3.0',
          known: true,
          family: 'newer',
          hasOurImage: true,
          hasStockImage: true,
          bootloader: false,
          radioVersion: 0x6a00002e,
          isDoormanRadio: true,
          packagedRadioVersion: 0x6a00002e,
          radioNeedsUpdate: false,
        },
        {
          serial: 'LHR-5E22A018',
          pid: 0x2300,
          hwid: 0x84020109,
          modelName: 'VIVE Tracker 3.0',
          known: true,
          family: 'newer',
          hasOurImage: true,
          hasStockImage: true,
          bootloader: false,
          radioVersion: 0x6a00002c,
          isDoormanRadio: true,
          packagedRadioVersion: 0x6a00002e,
          radioNeedsUpdate: true,
        },
        {
          serial: 'LHR-8F20C104',
          pid: 0x2301,
          hwid: 0x110f0009,
          modelName: 'Valve Index Controller',
          known: true,
          family: 'newer',
          hasOurImage: true,
          hasStockImage: true,
          bootloader: true,
          radioVersion: 0,
          isDoormanRadio: false,
          packagedRadioVersion: 0x6a00002e,
          radioNeedsUpdate: false,
        },
      ],
      uf2Drives: [
        {
          name: 'NICENANO',
          mount: 'E:\\',
          board: 'ProMicro-nRF52840',
          model: 'ProMicro nRF52840',
          softDevice: true,
          softDeviceText: 'S140 v6.1.1',
          usbSerial: 'F1A2B3C4D5E60718',
          usbPort: 'Port_#0002.Hub_#0001',
          attachment: '1.2',
          is52840: true,
        },
      ],
      dfuPorts: ['COM7'],
      dfuDevices: [
        {
          port: 'COM7',
          serial: 'HOLYIOT21017DFU',
          location: 'USB\\VID_1915&PID_521F\\HOLYIOT21017DFU',
        },
      ],
      slimevrReceivers: [
        {
          port: 'COM9',
          serial: 'SLM-8840219A',
          board: 'promicro_uf2',
          target: 'nrf52840',
          location: 'USB\\VID_1209&PID_7690\\SLM-8840219A',
          supported: true,
          boardId: 0,
          boardDisplay: 'SlimeVR nRF52840 Dongle',
          soc: 'nrf52840',
          bootloader: 'uf2',
          unsupportedReason: '',
        },
      ],
      baseStations: [
        {
          name: 'CRP DISABLD',
          mount: 'F:\\',
          device: '\\\\.\\PhysicalDrive3',
          usbSerial: 'LHB-100048A2',
          usbPort: 'Port_#0004.Hub_#0002',
          attachment: '1.4',
        },
      ],
    },
    extCalib: {
      installed: true,
      enabled: isConflictsMock,
      autolaunchEnabled: isConflictsMock,
      processRunning: isConflictsMock,
      driverPath: 'C:\\Program Files\\OpenVR-SpaceCalibrator',
      disabledByXjb: !isConflictsMock,
    },
    savedSpaceCalib: {
      profileId: 'H00001', profileName: 'Quest 3',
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
    savedFaceTracking: {
      ...defaultFaceConfig,
      globalTuning: { ...defaultFaceConfig.globalTuning },
      avatarOverrides: {},
      customRules: defaultFaceConfig.customRules.map((r) => ({ ...r })),
    },
    facePlugins: {
      pluginsDir: 'C:\\Users\\clara\\AppData\\Local\\XJBHouse\\face-plugins',
      plugins: [
        {
          id: 'demo-ear-perk',
          kind: 'mapping_pack',
          name: '萌宠耳朵联动包',
          version: '1.0.0',
          author: 'XJBHouse',
          description: '挑眉时联动触发模型耳部参数 /avatar/parameters/EarPerk',
          enabled: true,
          running: false,
          pid: null,
          ruleCount: 1,
          rules: defaultFaceConfig.customRules.map((r) => ({ ...r })),
          executable: '',
          args: [],
          protocol: 'xjb-osc',
          filePath: 'C:\\Users\\clara\\AppData\\Local\\XJBHouse\\face-plugins\\demo-ear-perk.json',
        },
      ],
      activeRules: defaultFaceConfig.customRules.map((r) => ({ ...r })),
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
          q: [0.3713, -0.0926, -0.8965, -0.2235],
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
          q: [0.8965, -0.2235, 0.3713, 0.0926],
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
          radio: 0x6a00002c,
          radioOld: true,
          radioIncompatible: false,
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
          radio: 0x6a000029,
          radioOld: true,
          radioIncompatible: true,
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
        staticSaved: false, continuousSaved: true,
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
      faceTracking: {
        enabled: true,
        paused: false,
        running: true,
        eyeValid: true,
        faceValid: true,
        offHeadMuted: false,
        vrcftConflict: isConflictsMock,
        sourceMode: 'auto',
        activeSource: 'vd',
        activeEyeSource: 'vd',
        activeFaceSource: 'vd',
        activePluginName: '',
        avatarId: 'avtr_a84f0e1c-9b2a-4c7e-82d0-1f49a02e1b88',
        avatarName: 'Karin · FT v2',
        matchedParams: 62,
        totalAvatarParams: 74,
        binaryParams: 18,
        oscQueryHttpPort: 54821,
        oscQueryUdpPort: 54822,
        inputHz: 90.0,
        oscOutHz: 89.4,
        processLatencyMs: 0.16,
        packetsSent: 14280,
        packetsIn: 14312,
        lastError: '',
        preview: {
          leftEyeX: 0.22,
          leftEyeY: 0.08,
          rightEyeX: 0.2,
          rightEyeY: 0.08,
          leftEyeOpen: 0.94,
          rightEyeOpen: 0.94,
          leftEyeWide: 0.12,
          rightEyeWide: 0.12,
          jawOpen: 0.24,
          mouthSmile: 0.42,
          mouthFrown: 0.02,
          mouthPucker: 0.08,
          cheekPuff: 0.05,
          browUp: 0.28,
          browDown: 0.04,
          tongueOut: 0.0,
        },
        usingAvatarOverride: false,
        config: {
          ...defaultFaceConfig,
          globalTuning: { ...defaultFaceConfig.globalTuning },
          avatarOverrides: {},
          customRules: defaultFaceConfig.customRules.map((r) => ({ ...r })),
        },
      },
      settings: {
        headsetProfile: {
          id: 'H00001', name: 'Quest 3', token: 'H00001/1', connected: true,
          manual: false, choices: [{ id: 'H00001', name: 'Quest 3' }],
          moved: false, multiple: false, dismissed: false,
        },
        roomLayout:true, recentCapture:true, reportBusy:false, report:{count:0,path:'',error:''},
        overshootLevel: 0,
        antiJitterLevel: 50,
        antiFlyLevel: 50,
        deviceTuning: {},
        useSteamVRRooms: true,
        steamvr: true,
        trackerNames: {},
        baseStations: {
          running: true,
          library: true,
          adapter: true,
          adapterInfo: 'Intel Wireless Bluetooth',
          error: '',
          scanning: false,
          scanned: true,
          waking: false,
          manage: true,
          autoPower: true,
          sleep: 'standby',
          stations: [
            {
              name: 'LHB-99A10001',
              id: 'ble:99A10001',
              version: 2,
              serial: 'LHB-99A10001',
              busy: false,
              action: '',
              ok: true,
              error: '',
            },
            {
              name: 'LHB-99B20002',
              id: 'ble:99B20002',
              version: 2,
              serial: 'LHB-99B20002',
              busy: false,
              action: '',
              ok: true,
              error: '',
            },
          ],
        },
      },
    },
  };
  if (typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('stock') === '1') {
    webPreviewState.telemetry.receivers = [
      { kind: 'watchman', serial: 'RX-001', connected: '' },
      { kind: 'watchman', serial: 'RX-002', connected: 'LHR-9A120002' },
    ];
  }
  return webPreviewState;
}

export function syncMockActiveMask(d: BridgeDongle): void {
  const autoDropBit = d.hopTuning.lockManual ? 0 : 1 << 6;
  const masked = d.homeMask & ~autoDropBit;
  d.channelMask = popcount16(masked) >= 5 ? masked : d.homeMask;
  d.hopAutoDropNow = popcount16(d.homeMask & ~d.channelMask);
}

export function isMockHopTuningEqual(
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

export function cloneMockDongle(d: BridgeDongle): BridgeDongle {
  return {
    ...d,
    hopTuning: { ...d.hopTuning },
    savedHopTuning: d.savedHopTuning ? { ...d.savedHopTuning } : undefined,
    hopChannels: d.hopChannels.map((c) => ({ ...c })),
    diag: { ...d.diag },
    relaySats: d.relaySats.map((r) => ({ ...r })),
    update: d.update ? { ...d.update } : undefined,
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
      manufacturer: 'Oculus',
      trackingSystem: 'oculus',
      serial: '1PASH5D1P17365',
      nativeLighthouse: false,
      battery: 0,
      charging: false,
      wireless: null,
      resourceRoot: 'virtualdesktop',
      registeredDeviceType: 'oculus/1PASH5D1P17365',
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
      manufacturer: 'Pico',
      trackingSystem: 'pico',
      serial: 'PA7J10MGH204',
      nativeLighthouse: false,
      battery: null,
      charging: false,
      wireless: null,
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
  return patch ? { ...baseHmd, registeredDeviceType: '', resourceRoot: '', ...patch } : { ...baseHmd };
}

export function cloneMockTelemetry(t: TelemetryState): TelemetryState {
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
    faceTracking: t.faceTracking
      ? (() => {
          const sec = Date.now() / 1000;
          const blinkPhase = sec % 4.2;
          const blinkDip = blinkPhase > 3.95 ? Math.sin(((blinkPhase - 3.95) / 0.25) * Math.PI) : 0;
          const ft = t.faceTracking;
          const cfg = ft.config;
          const open = ft.enabled ? Math.max(0.06, 0.96 - blinkDip * 0.88) : 1.0;
          const gx = ft.enabled ? Math.sin(sec * 0.9) * 0.34 : 0;
          const gy = ft.enabled ? Math.cos(sec * 0.65) * 0.18 : 0;
          return {
            ...ft,
            preview: {
              ...ft.preview,
              leftEyeX: gx,
              leftEyeY: gy,
              rightEyeX: gx * 0.96,
              rightEyeY: gy,
              leftEyeOpen: open,
              rightEyeOpen: open,
              jawOpen: ft.enabled ? 0.14 + Math.max(0, Math.sin(sec * 1.4)) * 0.26 : 0,
              mouthSmile: ft.enabled ? 0.32 + Math.sin(sec * 0.7) * 0.18 : 0,
              browUp: ft.enabled ? 0.18 + Math.max(0, Math.sin(sec * 0.8)) * 0.2 : 0,
              mouthPucker: ft.enabled ? Math.max(0, Math.cos(sec * 1.1)) * 0.22 : 0,
            },
            config: {
              ...cfg,
              globalTuning: { ...cfg.globalTuning },
              avatarOverrides: Object.fromEntries(
                Object.entries(cfg.avatarOverrides).map(([k, v]) => [k, { ...v }]),
              ),
              customRules: cfg.customRules.map((r) => ({ ...r })),
            },
          };
        })()
      : undefined,
    settings: t.settings
      ? {
          ...t.settings,
          deviceTuning: t.settings.deviceTuning
            ? Object.fromEntries(
                Object.entries(t.settings.deviceTuning).map(([k, v]) => [k, { ...v }]),
              )
            : {},
          baseStations: t.settings.baseStations
            ? {
                ...t.settings.baseStations,
                stations: t.settings.baseStations.stations?.map((s) => ({ ...s })),
              }
            : undefined,
        }
      : undefined,
  };
}

export function syncMockSpaceCalibFromSaved(st: WebPreviewState): void {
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
