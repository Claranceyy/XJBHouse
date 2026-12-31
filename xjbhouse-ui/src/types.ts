export interface TelemetryBase {
  serial: string;
  channel: string | number;
  mode?: string;
  channelObservedAt?: number;
  lh2: boolean;
  seen: boolean;
  placed: boolean;
  learned: boolean;
  observations: number;
  sigma: number;
  status: string;
  p: [number, number, number];
  q: [number, number, number, number];
  faults?: number;
}

export interface TelemetryDevice {
  serial: string;
  role: 'hmd' | 'controller' | 'tracker' | 'base';
  model: string;
  hand?: string;
  connected: boolean;
  enabled: boolean;
  imuDisabled: boolean;
  hidden?: boolean;
  battery: number | null; // 0..100
  charging: boolean;
  state: string;
  valid: boolean;
  p: [number, number, number];
  q: [number, number, number, number];
  v?: [number, number, number];
  primary?: string;
  bases?: string[];
  seeing?: string[];
  coverage?: Array<{ base: string; frames: number; sensors: number }>;
  basesSeen: number;
  result: string;
}

export interface TelemetryHmd {
  connected: boolean;
  serial: string;
  model: string;
  manufacturer: string;
  trackingSystem: string;
  nativeLighthouse: boolean;
  battery: number | null; // 0..100
  charging: boolean;
  activity: 'wearing' | 'idle' | 'standby' | 'unknown';
  standby: boolean;
  ipdMm: number | null;
  refreshHz: number | null;
  renderWidth: number | null;
  renderHeight: number | null;
  /** OpenVR Prop_DeviceIsWireless_Bool（旧驱动未上报时为 null/undefined） */
  wireless?: boolean | null;
  /** OpenVR Prop_SecondsFromVsyncToPhotons_Float 换算毫秒（显示/链路预测延迟） */
  displayLatencyMs?: number | null;
  /** OpenVR Prop_RegisteredDeviceType_String（辅助识别串流驱动来源） */
  registeredDeviceType?: string;
  /** OpenVR Prop_DriverVersion_String */
  driverVersion?: string;
  /** OpenVR Prop_ResourceRoot_String（如 Virtual Desktop 的 "virtualdesktop"） */
  resourceRoot?: string;
  valid: boolean;
  result: string;
  p: [number, number, number];
  q: [number, number, number, number];
  v?: [number, number, number];
}

export interface TelemetryExternalDevice {
  id: number;
  serial: string;
  role: 'controller' | 'tracker';
  hand: 'left' | 'right' | '';
  model: string;
  manufacturer: string;
  trackingSystem: string;
  connected: boolean;
  battery: number | null; // 0..100
  charging: boolean;
  valid: boolean;
  p: [number, number, number];
  q: [number, number, number, number];
}

export interface SpaceCalibManual {
  xCm: number;
  yCm: number;
  zCm: number;
  yawDeg: number;
  pitchDeg: number;
  rollDeg: number;
  scalePct: number;
}

export interface SpaceCalibState {
  staticSaved?: boolean;
  continuousSaved?: boolean;
  enabled: boolean;
  active: boolean;
  mode: 'static' | 'continuous';
  state:
    | 'idle'
    | 'sampling'
    | 'computing'
    | 'learning_mount'
    | 'aligned'
    | 'frozen_coasting'
    | 'error';
  speed: 'fast' | 'normal' | 'slow';
  refSerial: string;
  targetSerial: string;
  continuous: boolean;
  contTrackerSerial: string;
  hideHeadTracker: boolean;
  mountLearned: boolean;
  coastingFrozen: boolean;
  progress: number;
  samplesCollected: number;
  samplesTarget: number;
  rmsErrorMm: number;
  liveOffsetMm: number | null;
  axisCoveragePct?: number;
  qualityScore?: number;
  qualityGrade?: 'none' | 'excellent' | 'good' | 'fair' | 'poor';
  qualityHint?: string;
  needsMultiAxisHint?: boolean;
  roomId: string;
  autoApply: boolean;
  manual: SpaceCalibManual;
  lastError: string;
}

export interface ExternalSpaceCalibStatus {
  installed: boolean;
  enabled: boolean;
  autolaunchEnabled?: boolean;
  processRunning: boolean;
  driverPath: string;
  disabledByXjb: boolean;
}

export interface HeadsetProfile {
  id: string;
  name: string;
  choices: { id: string; name: string }[];
  manual: boolean;
  token: string;
  connected: boolean;
  error?: string;
  moved?: boolean;
  multiple?: boolean;
  dismissed?: boolean;
}

export function getHeadsetProfile(live: TelemetryState | null | undefined): HeadsetProfile | undefined {
  return live?.settings?.headsetProfile;
}

export function sameHeadsetProfile(left?: HeadsetProfile, right?: HeadsetProfile): boolean {
  return left?.token === right?.token && left?.connected === right?.connected && left?.id === right?.id;
}

// Older drivers have no profile field. An explicit empty profile needs a user choice.
export function canCalibrateHeadset(profile?: HeadsetProfile): boolean {
  return !profile || !!(profile.connected && profile.id && profile.token);
}

export interface SavedSpaceCalibConfig {
  profileId?: string;
  profileName?: string;
  enabled: boolean;
  autoApply: boolean;
  speed: 'fast' | 'normal' | 'slow';
  refSerial: string;
  targetSerial: string;
  continuous: boolean;
  contTrackerSerial: string;
  hideHeadTracker: boolean;
  manual?: Partial<SpaceCalibManual>;
}

export interface TelemetryReceiver {
  serial: string;
  /** C++ 驱动下发当前已连设备序列号字符串（空串表示未连），兼容旧 mock 布尔值 */
  connected: boolean | string;
  kind?: string;
  linked?: boolean;
  slot?: number;
  paired?: boolean;
  loss?: number;
  drops?: number;
  rssi?: [number, number];
  kBytesPerSec?: number;
  framesPerSec?: number;
  viaRepeater?: number;
  viaRepeaterShare?: number;
  firmware?: number;
  firmwareOld?: boolean;
  radio?: number;
  radioOld?: boolean;
  radioIncompatible?: boolean;
  update?: string;
  updateProgress?: number;
  updateError?: string;
}

export interface BaseStationBleStation {
  name: string;
  id: string;
  version: number;
  serial: string;
  busy: boolean;
  action: string;
  ok: boolean;
  error: string;
}

export interface BaseStationBleStatus {
  running: boolean;
  library?: boolean;
  adapter?: boolean;
  adapterInfo?: string;
  error?: string;
  scanning?: boolean;
  scanned?: boolean;
  waking?: boolean;
  manage: boolean;
  autoPower: boolean;
  sleep: 'standby' | 'off';
  stations?: BaseStationBleStation[];
}

export interface SharedBodyMapEntry {
  itemKey: string;
  serial?: string;
  dongleSerial?: string;
  slot?: number;
  badge?: string;
}

export type SharedTarkovHudSkin = 'tarkov' | 'girl' | 'cat';

export interface SharedBodyMapPayload {
  version: number;
  slots: Record<string, SharedBodyMapEntry>;
  skin?: SharedTarkovHudSkin;
  locale?: import('./i18n/translate').UiLocale;
}

export interface TelemetryDoormanRepeater {
  id: number;
  answering: boolean;
  lastAnswer?: number;
  asksPerSec?: number;
  answersPerSec?: number;
  wireless?: boolean;
  serial?: string;
  hardwareId?: string;
  board?: number;
  firmware?: number;
  state?: number;
  hearsMainRssi?: number;
  heardRssi?: number | number[];
}

export interface TelemetryDoormanDongle {
  serial: string;
  role: 'main' | 'repeater';
  storedRole?: number;
  wiredPolling?: boolean;
  netBase: string;
  board?: number;
  auto?: boolean;
  autoMask?: number;
  repeaterEnabled?: boolean;
  pairing?: boolean;
  repeaterMask?: number;
  repeaters?: TelemetryDoormanRepeater[];
  relaying?: boolean;
  uselessFor?: number;
  repeaterId?: number;
  mainBase?: string;
  main?: string;
  following?: boolean;
  mainRssi?: number;
  heard?: Array<{ slot: number; perSec: number; rssi: number }>;
  state?: number;
  channelMask?: number;
  homeMask?: number;
  hopAutoDropNow?: number;
  hopAutoDropTotal?: number;
  hopLoss?: number[];
  hopAutoDropCount?: number[];
  hopAutoDropSec?: number[];
}

export interface DeviceTuningEntry {
  overshootLevel: number;
  antiJitterLevel: number;
  antiFlyLevel: number;
}

export interface SavedTrackingConfig extends DeviceTuningEntry {
  deviceTuning: Record<string, DeviceTuningEntry>;
}

export interface TelemetryState {
  type: 'state';
  t: number;
  room: {
    id: string;
    settled: boolean;
    epoch: number;
    settleSigma: number;
    resets: number;
    learned: number;
    seen: number;
  };
  bases: TelemetryBase[];
  devices: TelemetryDevice[];
  receivers: TelemetryReceiver[];
  dongles?: TelemetryDoormanDongle[];
  hmd?: TelemetryHmd | null;
  externalDevices?: TelemetryExternalDevice[];
  spaceCalib?: SpaceCalibState;
  faceTracking?: FaceTrackingState | null;
  settings?: {
    headsetProfile?: HeadsetProfile;
    roomMovement?: Pick<HeadsetProfile, 'moved' | 'multiple' | 'dismissed'>;
    baseStations?: BaseStationBleStatus;
    deviceTuning?: Record<string, DeviceTuningEntry>;
    [key: string]: unknown;
  };
}

export type FaceSourceMode = 'auto' | 'vd' | 'steamlink' | 'pico' | 'pico_space_pro' | 'mobile' | 'diy' | 'osc';
export type FaceEyeSource = 'auto' | 'vd' | 'steamlink' | 'pico' | 'pico_space_pro' | 'mobile' | 'etvr' | 'osc' | 'none';
export type FaceMouthSource = 'auto' | 'vd' | 'steamlink' | 'pico' | 'mobile' | 'babble' | 'osc' | 'none';

export interface FaceShapeRange {
  min: number;
  max: number;
}

export interface FaceTuningParams {
  eyeSmoothing: number;
  faceSmoothing: number;
  blinkSensitivity: number;
  gazeScaleX: number;
  gazeScaleY: number;
  gazeOffsetY: number;
  jawGain: number;
  mouthGain: number;
  browGain: number;
  cheekGain: number;
  tongueGain: number;
  deadband: number;
  regionEyeGaze: boolean;
  regionEyeLid: boolean;
  regionBrow: boolean;
  regionCheek: boolean;
  regionMouth: boolean;
  regionTongue: boolean;
  shapeRanges?: Record<string, FaceShapeRange>;
}

export interface FaceCustomRule {
  id: string;
  packName: string;
  sourceParam: string;
  targetAddress: string;
  scale: number;
  offset: number;
  clampMin: number;
  clampMax: number;
  invert: boolean;
  asBool: boolean;
  boolThreshold: number;
  enabled: boolean;
}

export interface FaceTrackingConfig {
  enabled: boolean;
  eyeEnabled: boolean;
  faceEnabled: boolean;
  sourceMode: FaceSourceMode;
  eyeSource?: FaceEyeSource;
  faceSource?: FaceMouthSource;
  oscOutHost: string;
  oscOutPort: number;
  steamLinkPort: number;
  picoPort: number;
  customOscInPort: number;
  liveLinkPort?: number;
  meowFacePort?: number;
  babblePort?: number;
  customOscAllowLan?: boolean;
  sendVrcNativeEye: boolean;
  picoSteamVrEyeGaze?: boolean;
  autoCloseOnOffHead: boolean;
  binaryEncoding: boolean;
  usePerAvatarConfig: boolean;
  paused: boolean;
  maxSendHz: number;
  globalTuning: FaceTuningParams;
  avatarOverrides: Record<string, FaceTuningParams>;
  customRules: FaceCustomRule[];
}

export interface FacePreviewValues {
  leftEyeX: number;
  leftEyeY: number;
  rightEyeX: number;
  rightEyeY: number;
  leftEyeOpen: number;
  rightEyeOpen: number;
  leftEyeWide: number;
  rightEyeWide: number;
  jawOpen: number;
  mouthSmile: number;
  mouthFrown: number;
  mouthPucker: number;
  cheekPuff: number;
  browUp: number;
  browDown: number;
  tongueOut: number;
}

export interface FaceTrackingState {
  enabled: boolean;
  paused: boolean;
  running: boolean;
  eyeValid: boolean;
  faceValid: boolean;
  offHeadMuted: boolean;
  vrcftConflict: boolean;
  sourceMode: FaceSourceMode;
  activeSource: string;
  activeEyeSource?: string;
  activeFaceSource?: string;
  activePluginName: string;
  avatarId: string;
  avatarName: string;
  matchedParams: number;
  totalAvatarParams: number;
  binaryParams: number;
  oscQueryHttpPort: number;
  oscQueryUdpPort: number;
  oscQueryClients?: number;
  picoNativeEyeHooked?: boolean;
  picoNativeEyeStreaming?: boolean;
  picoSteamVrEyeInjected?: boolean;
  picoHookModule?: string;
  picoHookDiag?: string;
  inputHz: number;
  oscOutHz: number;
  processLatencyMs: number;
  packetsSent: number;
  packetsIn: number;
  lastError: string;
  preview: FacePreviewValues;
  usingAvatarOverride: boolean;
  config: FaceTrackingConfig;
}

export interface FacePluginEntry {
  revision?: string;
  id: string;
  kind: 'mapping_pack' | 'process_plugin';
  name: string;
  version: string;
  author: string;
  description: string;
  enabled: boolean;
  running: boolean;
  pid?: number | null;
  ruleCount: number;
  rules: FaceCustomRule[];
  executable: string;
  args: string[];
  protocol: string;
  filePath: string;
}

export interface FacePluginBundleState {
  pluginsDir: string;
  plugins: FacePluginEntry[];
  activeRules: FaceCustomRule[];
}

export interface TelemetryLog {
  type: 'log';
  t: number;
  level: string;
  serial: string;
  text: string;
}

export interface InstallerStatus {
  product: string;
  version: string;
  steamvrRoot: string;
  steamvrSaved: boolean;
  steamvrValid: boolean;
  driverFound: boolean;
  installed: boolean;
  installedVersion: string;
  driverOutdated?: boolean;
  buildTime: number;
  hasStockBackup: boolean;
  replaced: boolean;
  driverRepairRequired?: boolean;
  packageHasDriver: boolean;
  deviceAccessInstalled: boolean;
  runningRuntimes: string[];
  runtimeIds?: string[];
  dataDir: string;
}

export function formatVersionTag(ver: string | undefined): string {
  const clean = (ver || '1.3.8').split('-')[0].replace(/^v/i, '');
  return `v${clean}`;
}

function parseSemverTuple(ver?: string): [number, number, number, number] | null {
  const base = (ver ?? '').trim().replace(/^v/i, '').split(/[-+]/)[0];
  if (!base) return null;
  const parts = base.split('.');
  const major = Number.parseInt(parts[0] ?? '', 10);
  if (!Number.isFinite(major)) return null;
  const minor = parts.length > 1 ? Number.parseInt(parts[1] ?? '0', 10) : 0;
  const patch = parts.length > 2 ? Number.parseInt(parts[2] ?? '0', 10) : 0;
  const rev = parts.length > 3 ? Number.parseInt(parts[3] ?? '0', 10) : 0;
  if (!Number.isFinite(minor) || !Number.isFinite(patch) || !Number.isFinite(rev)) return null;
  return [major, minor, patch, rev];
}

export function isSemverOlder(installedVer?: string, targetVer?: string): boolean {
  const instRaw = (installedVer ?? '').trim();
  if (!instRaw) return true;
  const inst = parseSemverTuple(instRaw);
  const target = parseSemverTuple(targetVer);
  if (!inst || !target) return false;
  for (let i = 0; i < 4; i += 1) {
    if (inst[i] < target[i]) return true;
    if (inst[i] > target[i]) return false;
  }
  return false;
}

// Reinstalling a replaced driver is a separate, explicit action. Never combine
// it with a hardware write or force-close Steam while its update is in progress.
export function flashDriverBlock(st: InstallerStatus | null | undefined): string {
  if (!st) return '';
  if (st.installed && st.driverRepairRequired) {
    return '为防止 SteamVR 与 XJBHouse 同时刷写设备，已阻止本次刷写。请到「驱动」页点「更新驱动」。';
  }
  if (st.replaced || st.driverRepairRequired || (!st.installed && st.hasStockBackup)) {
    return 'XJB 定位驱动已被替换或缺失。请到「驱动」页点「修复驱动」后再刷写。若 SteamVR 正在更新，请先等它更新完。';
  }
  return '';
}

export function isInstalledDriverOutdated(
  st: InstallerStatus | null,
  appVer?: string,
): boolean {
  if (!st?.installed) return false;
  if (st.driverOutdated) return true;
  return isSemverOlder(st.installedVersion, appVer || st.version);
}

export interface WiredCheck {
  serial: string;
  pid: number;
  hwid: number;
  restore: boolean;
  expected: number;
  observed: number;
  state: 'verified' | 'mismatch' | 'pending';
}

export interface JobStatus {
  /** Absent on legacy bridges. Zero denotes the idle initial state. */
  jobId?: number;
  /** First log index in a bridge response, zero for a complete snapshot. */
  logOffset?: number;
  otaSteps?: import('./lib/otaBatch').OtaStep[];
  wiredChecks?: WiredCheck[];
  /** Derived in the UI from this invocation's complete, identity-checked result. */
  wiredOutcome?: WiredCheck['state'];
  running: boolean;
  finished: boolean;
  ok: boolean;
  progress: number;
  statusText: string;
  error: string;
  logs: string[];
}

export interface BridgeDongleSlot {
  slot: number;
  used: boolean;
  active: boolean;
  pairId: string;
  serial: string;
  model: string;
  source: string;
  nickname: string;
  rssiDongle: number;
  rssiDevice: number;
  pollsPerSec: number;
  lossPercent: number;
  framesPerSec: number;
  kBytesPerSec: number;
  dropsPerSec: number;
  resendsPerSec: number;
  imuHz: number;
  lightPerSec: number;
  relayPerSec: number;
  relaySharePct?: number;
  relayRssi: number;
  radio?: number;
  storedRadio?: number;
  radioPackaged?: number;
  radioUpdate?: boolean;
  radioIncompatible?: boolean;
  battery?: number | null;
  charging?: boolean;
}

export interface BridgeDongleUpdateInfo {
  packaged: number;
  packagedExt: number;
  ext: number;
  available: boolean;
  blocked: string;
}

export interface BridgeHopChannel {
  index: number;
  freqMHz: number;
  rfChannel: number;
  wifiHint?: string;
  loss: number;
  lossAvg: number;
  lossPeak: number;
  lossSamples?: number;
  autoDropCount: number;
  autoDropSec: number;
  rfValid: boolean;
  rfPeakDbm: number;
  rfAvgDbm: number;
  rfBusyPct: number;
  rfGrade: number;
  rfGradeWord: string;
}

export interface BridgeDongle {
  serial: string;
  open: boolean;
  error: string;
  firmware: number;
  boardId: number;
  boardName: string;
  bootloader: string;
  bank: number;
  slotCount: number;
  uptimeMs: number;
  joined: number;
  paired: number;
  pairing: boolean;
  pairTarget: number;
  pairUntil: number;
  kBytesPerSec: number;
  currentChannel?: number;
  joinsHeard?: number;
  hopLossSamples?: number;
  channelMask: number;
  homeMask: number;
  haveHome: boolean;
  savedHomeMask?: number;
  haveSavedHome?: boolean;
  haveHopTuning: boolean;
  hopTuningSaved?: boolean;
  hopAutoDropNow: number;
  hopAutoDropTotal: number;
  hopTuning: {
    badPct: number;
    minOn: number;
    everywherePct: number;
    lowerQuartile: boolean;
    lockManual: boolean;
  };
  savedHopTuning?: {
    badPct: number;
    minOn: number;
    everywherePct: number;
    lowerQuartile: boolean;
    lockManual: boolean;
  };
  hopChannels: BridgeHopChannel[];
  diag: {
    active: boolean;
    hasReport: boolean;
    mode: number;
    elapsedSec: number;
    lossTicks: number;
    rfPasses: number;
  };
  scanFirst: number;
  scanPasses: number;
  scanPeakHold?: boolean;
  scanAgeSec?: number;
  scanProgress: number;
  scanTotal: number;
  scanSeq: number;
  scan: number[];
  scanLive: number[];
  scanFrames: Array<{ seq: number; bins: number[] }>;
  scanAvg: number[];
  scanBusyPct: number[];
  haveTiming: boolean;
  timingMode: number;
  timingModeNow?: number;
  cycleUs: number;
  slotUs: number;
  extras: boolean;
  haveRole: boolean;
  role: 'main' | 'repeater';
  storedRole: number;
  wiredPolling?: boolean;
  satId: number;
  netBase: string;
  mainBase: string;
  relaying: boolean;
  satMask: number;
  autoMask?: number;
  satSynced: boolean;
  satState?: number;
  satMainRssi: number;
  relaySats: Array<{
    id: number;
    enabled: boolean;
    wireless?: boolean;
    asksPerSec: number;
    srepsPerSec: number;
    acceptedPerSec: number;
    msSinceSrep: number;
    autoSerial: string;
    autoHardwareId?: string;
    autoFirmware: number;
    autoBoard?: number;
    autoBoardName?: string;
    autoState?: number;
    hearsMainRssi: number;
    heardRssi: number;
    packagedFirmware?: number;
    updateAvailable?: boolean;
  }>;
  slots: BridgeDongleSlot[];
  update?: BridgeDongleUpdateInfo;
  repeaterEnabled?: boolean;
  autoRepeater?: boolean;
  xjbFlashSupported?: boolean;
}

export interface DeviceTypeEntry {
  serial: string;
  pid: number;
  hwid?: number;
  modelName: string;
  kind: string;
  error: string;
}

export interface DeviceTypeScan {
  devices: DeviceTypeEntry[];
  backupDir: string;
}

export interface FirmwareBoardInfo {
  id: number;
  name: string;
  display: string;
  soc: string;
  bootloader: string;
  note: string;
  indexRadio: boolean;
  dfuByPads: boolean;
}

export interface FirmwareBaseStationDrive {
  name: string;
  mount: string;
  device: string;
  usbSerial?: string;
  usbPort?: string;
  attachment?: string;
}

export interface FirmwareUf2Drive {
  name: string;
  mount: string;
  board: string;
  model: string;
  softDevice: boolean;
  softDeviceText?: string;
  usbSerial?: string;
  usbPort?: string;
  attachment?: string;
  is52833?: boolean;
  is52840?: boolean;
}

export interface FirmwareDfuDevice {
  port: string;
  serial: string;
  location: string;
}

export interface FirmwareSlimevrReceiver {
  port: string;
  serial: string;
  board: string;
  target: string;
  location: string;
  supported: boolean;
  boardId: number;
  boardDisplay: string;
  soc: string;
  bootloader: string;
  unsupportedReason: string;
}

export interface FirmwareWiredDevice {
  serial: string;
  pid: number;
  hwid: number;
  modelName: string;
  known: boolean;
  family: string;
  hasOurImage: boolean;
  hasStockImage: boolean;
  bootloader?: boolean;
  radioVersion?: number;
  isDoormanRadio?: boolean;
  packagedRadioVersion?: number;
  radioNeedsUpdate?: boolean;
}

export interface FirmwareScanUsb {
  busy: boolean;
  activeWiredSkipped?: boolean;
  packagedDongleVersion?: number;
  hasLhbsImage?: boolean;
  hasStockBaseImage?: boolean;
  boards?: FirmwareBoardInfo[];
  baseStations?: FirmwareBaseStationDrive[];
  uf2Drives?: FirmwareUf2Drive[];
  dfuPorts?: string[];
  dfuDevices?: FirmwareDfuDevice[];
  slimevrReceivers?: FirmwareSlimevrReceiver[];
  wiredDevices?: FirmwareWiredDevice[];
}

export interface FirmwareScanAll {
  firmwareFolder: string;
  packagedDongleVersion: number;
  minDongleVersion?: number;
  xjbExtVersion?: number;
  hasLhbsImage: boolean;
  hasStockBaseImage: boolean;
  boards: FirmwareBoardInfo[];
  baseStations: FirmwareBaseStationDrive[];
  uf2Drives: FirmwareUf2Drive[];
  dfuPorts: string[];
  dfuDevices?: FirmwareDfuDevice[];
  slimevrReceivers?: FirmwareSlimevrReceiver[];
  doormanDongles: Array<{
    serial: string;
    label: string;
    firmware: number;
    boardId: number;
    boardName: string;
    bootloader: string;
    bank: number;
    banked: boolean;
    nordicDfu: boolean;
    indexRadio: boolean;
    slots: number;
    needsUpdate: boolean;
  }>;
  wiredDevices: FirmwareWiredDevice[];
  wirelessDevices: Array<{
    key: string;
    route: string;
    dongle: string;
    slot: number;
    serial: string;
    hwid: number;
    modelName: string;
    known: boolean;
    family?: string;
    radioVersion: number;
    isDoormanRadio: boolean;
    needsUpdate: boolean;
    hasOurImage: boolean;
    hasStockImage: boolean;
  }>;
  stockModels: Array<{ index: number; hwid: number; name: string }>;
}

export interface VrInputEvent {
  kind: 'move' | 'down' | 'up' | 'scroll' | 'leave' | 'key_done';
  x?: number;
  y?: number;
  dx?: number;
  dy?: number;
  button?: number;
  text?: string;
  user?: number;
}

export interface AppInfo {
  product: string;
  version: string;
  bridge_loaded: boolean;
  bridge_path: string | null;
  telemetry_port: number;
  telemetry_connected: boolean;
  vr_overlay_running: boolean;
  vr_overlay_visible: boolean;
  launch: {
    overlay_mode: boolean;
    driver_dir: string | null;
    initial_page: string | null;
    initial_theme?: string | null;
    open_tab?: string | null;
    post_ota?: boolean;
    deep_link_url?: string | null;
    target_device?: string | null;
    ota_rollback_error?: string | null;
  };
}

export type OtaChannelMode = 'auto' | 'direct' | 'mirror';

export interface OtaCheckResult {
  currentVersion: string;
  latestVersion: string;
  hasUpdate: boolean;
  releaseName: string;
  notes: string;
  publishedAt: string;
  assetName: string;
  assetSize: number;
  downloadUrl: string;
  releasePageUrl: string;
  source: string;
  error: string;
}

export interface OtaProgressEvent {
  stage: 'checking' | 'downloading' | 'verifying' | 'extracting' | 'applying' | 'done' | 'error';
  percent: number;
  downloadedBytes: number;
  totalBytes: number;
  message: string;
}

export interface ChangelogEntry {
  tag: string;
  releaseName: string;
  notes: string;
  publishedAt: string;
  releasePageUrl: string;
}

export interface ChangelogFetchResult {
  entries: ChangelogEntry[];
  source: string;
  error: string;
}
