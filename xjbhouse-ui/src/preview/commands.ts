import { TRACKING_KEYS, readTrackingConfig } from '../lib/trackingTuningValues';
import { collectOtaItems, otaCommandTarget } from '../lib/otaBatch';
import {
  popcount16,
  syncMockActiveMask,
  isMockHopTuningEqual,
  cloneMockDongle,
  cloneMockTelemetry,
  syncMockSpaceCalibFromSaved,
  getWebPreviewState,
  emitWebEvent,
  type MockFlashJobStep,
  type WebPreviewState,
} from './state';
import type {
  DeviceTuningEntry,
  FaceCustomRule,
  FaceEyeSource,
  FaceMouthSource,
  FaceSourceMode,
  FaceTrackingConfig,
  FaceTuningParams,
  InstallerStatus,
  JobStatus,
  SavedTrackingConfig,
  TelemetryState,
} from '../types';

function clampMockPct(v: unknown, fb = 50): number {
  const n = typeof v === 'number' && Number.isFinite(v) ? v : fb;
  return Math.max(0, Math.min(100, Math.round(n)));
}

function readMockTrackingConfig(st: WebPreviewState): SavedTrackingConfig {
  const s = st.telemetry.settings ?? {};
  return readTrackingConfig(s);
}

function applyMockTrackingPatch(
  st: WebPreviewState,
  params: Record<string, unknown>,
): SavedTrackingConfig {
  if (!st.telemetry.settings) st.telemetry.settings = {};
  const s = st.telemetry.settings;
  const cur = readMockTrackingConfig(st);
  const action = String(params.action ?? 'set_global');
  const patch =
    params.tuning && typeof params.tuning === 'object'
      ? (params.tuning as Record<string, unknown>)
      : params;
  const singleKey = typeof params.key === 'string' ? params.key : '';

  if (action === 'set_global') {
    for (const k of TRACKING_KEYS) {
      if (typeof patch[k] === 'number') s[k] = clampMockPct(patch[k], cur[k]);
    }
    if (
      TRACKING_KEYS.some((k) => k === singleKey) &&
      typeof params.value === 'number'
    ) {
      s[singleKey] = clampMockPct(params.value, cur[singleKey as keyof DeviceTuningEntry]);
    }
    return readMockTrackingConfig(st);
  }

  const ser = String(params.serial ?? '').trim().toUpperCase();
  if (!ser) throw new Error('缺少设备序列号');
  const dtMap: Record<string, DeviceTuningEntry> = { ...cur.deviceTuning };

  if (action === 'clear_device') {
    if (ser === '*') {
      s.deviceTuning = {};
    } else {
      delete dtMap[ser];
      s.deviceTuning = dtMap;
    }
    return readMockTrackingConfig(st);
  }

  const entry: DeviceTuningEntry = dtMap[ser]
    ? { ...dtMap[ser] }
    : {
        overshootLevel: cur.overshootLevel,
        antiJitterLevel: cur.antiJitterLevel,
        antiFlyLevel: cur.antiFlyLevel,
      };
  for (const k of TRACKING_KEYS) {
    if (typeof patch[k] === 'number') entry[k] = clampMockPct(patch[k], entry[k]);
  }
  if (
    TRACKING_KEYS.some((k) => k === singleKey) &&
    typeof params.value === 'number'
  ) {
    const key = singleKey as keyof DeviceTuningEntry;
    entry[key] = clampMockPct(params.value, entry[key]);
  }
  dtMap[ser] = entry;
  s.deviceTuning = dtMap;
  return readMockTrackingConfig(st);
}

function shouldForceMockFlashFail(): boolean {
  return (
    typeof window !== 'undefined' &&
    new URLSearchParams(window.location.search).get('flashFail') === '1'
  );
}

function startMockFlashJob(
  st: WebPreviewState,
  cfg: {
    steps: MockFlashJobStep[];
    ok: boolean;
    error?: string;
    finalStatusText: string;
    finalLogs?: string[];
    wiredChecks?: JobStatus['wiredChecks'];
    onFinish?: () => void;
  },
): JobStatus {
  if (st.mockJob?.snapshot.running) throw new Error('已有硬件任务正在运行');
  const jobId = (st.mockJob?.snapshot.jobId ?? 0) + 1;
  const forceFail = shouldForceMockFlashFail();
  const willOk = forceFail ? false : cfg.ok;
  const errMsg = forceFail
    ? cfg.error || '模拟刷写失败（flashFail=1）'
    : (cfg.error ?? '');
  const first = cfg.steps[0] ?? { progress: 0.15, statusText: '正在准备刷写...' };
  const initialLogs = first.log ? [first.log] : [];
  const snapshot: JobStatus = {
    jobId,
    logOffset: 0,
    running: true,
    finished: false,
    ok: false,
    progress: first.progress,
    statusText: first.statusText,
    error: '',
    logs: [...initialLogs],
  };
  st.mockJob = {
    steps: cfg.steps,
    stepIndex: 0,
    ok: willOk,
    error: errMsg,
    finalStatusText: cfg.finalStatusText,
    finalLogs: cfg.finalLogs ?? [],
    wiredChecks: willOk ? cfg.wiredChecks : undefined,
    onFinish: willOk ? cfg.onFinish : undefined,
    snapshot,
  };
  return { ...snapshot, logs: [...snapshot.logs] };
}

function pollMockFlashJob(st: WebPreviewState): JobStatus {
  const job = st.mockJob;
  if (!job) {
    return {
      jobId: 0,
      logOffset: 0,
      running: false,
      finished: false,
      ok: false,
      progress: 0,
      statusText: '',
      error: '',
      logs: [],
    };
  }
  if (!job.snapshot.running) {
    return { ...job.snapshot, logs: [...job.snapshot.logs] };
  }

  job.stepIndex += 1;
  if (job.stepIndex < job.steps.length) {
    const step = job.steps[job.stepIndex];
    const nextLogs = step.log ? [...job.snapshot.logs, step.log] : [...job.snapshot.logs];
    job.snapshot = {
      jobId: job.snapshot.jobId,
      logOffset: 0,
      running: true,
      finished: false,
      ok: false,
      progress: step.progress,
      statusText: step.statusText,
      error: '',
      logs: nextLogs,
    };
    return { ...job.snapshot, logs: [...job.snapshot.logs] };
  }

  const finalLogs = [...job.snapshot.logs, ...job.finalLogs];
  if (job.ok) {
    job.onFinish?.();
  }
  job.snapshot = {
    jobId: job.snapshot.jobId,
    logOffset: 0,
    running: false,
    finished: true,
    ok: job.ok,
    progress: job.ok ? 1 : job.snapshot.progress,
    statusText: job.ok ? job.finalStatusText : job.error || '刷写失败',
    error: job.ok ? '' : job.error,
    logs: finalLogs,
    wiredChecks: job.wiredChecks,
  };
  return { ...job.snapshot, logs: [...job.snapshot.logs] };
}

let mockCalibTimer: number | null = null;
function clearMockCalibTimer() {
  if (mockCalibTimer !== null && typeof window !== 'undefined') {
    window.clearInterval(mockCalibTimer);
    mockCalibTimer = null;
  }
}

function mockPowerOff(st: WebPreviewState, serial: string) {
  const device = st.telemetry.devices.find(d => d.serial === serial);
  if (device) {
    device.connected = device.valid = false;
    device.state = device.result = 'offline';
    device.basesSeen = 0;
    device.bases = [];
    device.seeing = [];
    device.coverage = [];
  }
  for (const rx of st.telemetry.receivers) {
    if (rx.connected !== serial) continue;
    rx.connected = '';
    rx.linked = false;
    rx.kBytesPerSec = rx.framesPerSec = 0;
  }
  for (const d of [st.dongle, ...st.extraDongles]) {
    for (const slot of d.slots) {
      if (slot.serial === serial) slot.active = false;
    }
    d.joined = d.slots.filter(s => s.active).length;
  }
}

function mockPair(st: WebPreviewState, serial: unknown, seconds: number) {
  const target = [st.dongle, ...st.extraDongles].find(x => x.serial === serial);
  if (!target) throw new Error('接收器未就绪');
  target.pairing = seconds > 0;
  target.pairUntil = seconds > 0 ? Date.now() / 1000 + seconds : 0;
  return target;
}

export function mockBridgeInvoke<T>(method: string, params: Record<string, unknown>): T {
  const st = getWebPreviewState();
  const d = st.dongle;

  switch (method) {
    case 'dongles.snapshot': {
      const stockPreview =
        typeof window !== 'undefined' &&
        new URLSearchParams(window.location.search).get('stock') === '1';
      return {
        wiredPair: [...st.wiredPair],
        dongles: stockPreview
          ? []
          : [cloneMockDongle(d), ...st.extraDongles.map(cloneMockDongle)],
      } as unknown as T;
    }

    case 'dongles.set_wired_pair': {
      const next = params.enabled ? [String(params.first), String(params.second)] : [];
      const receivers = [d, ...st.extraDongles];
      if (next.length && (next[0] === next[1] || !next.every(s => receivers.some(r => r.open && r.serial === s))))
        throw new Error('请选择两根不同的 USB 接收器');
      st.wiredPair = next;
      for (const receiver of receivers) {
        receiver.wiredPolling = next.includes(receiver.serial);
      }
      return { ok: true } as T;
    }

    case 'dongles.set_name': {
      const targetSerial = typeof params.serial === 'string' ? params.serial : d.serial;
      const targetDongle =
        [d, ...st.extraDongles].find((item) => item.serial === targetSerial) ?? d;
      const slotIdx = Number(params.slot ?? -1);
      const nextName = typeof params.name === 'string' ? params.name : '';
      const found = targetDongle.slots.find((s) => s.slot === slotIdx);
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
      return { ok: true } as unknown as T;
    case 'dongles.power_off': {
      const target = [d, ...st.extraDongles].find(x => x.serial === params.serial);
      const slot = target?.slots.find(s => s.slot === params.slot);
      if (!target || !slot?.active) throw new Error('Slot is offline');
      if (params.expectedPairId && params.expectedPairId !== slot.pairId) throw new Error('Binding changed');
      if (slot.serial) mockPowerOff(st, slot.serial);
      else {
        slot.active = false;
        target.joined = target.slots.filter(s => s.active).length;
      }
      return { ok: true } as T;
    }

    case 'dongles.pair':
    case 'dongles.stop_pair':
      mockPair(st, params.serial, method === 'dongles.pair' ? Number(params.seconds ?? 30) : 0);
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
      d.haveSavedHome = Boolean(d.xjbFlashSupported);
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

    case 'dongles.set_repeater_mode':
      d.repeaterEnabled = Boolean(params.enabled);
      return { ok: true, enabled: d.repeaterEnabled } as unknown as T;

    case 'dongles.set_repeaters': {
      const targetSerial = String(params.serial ?? d.serial);
      const target =
        [d, ...st.extraDongles].find((x) => x.serial === targetSerial) ?? d;
      const mask = Number(params.mask ?? target.satMask) & 0x03;
      target.satMask = mask;
      target.relaying = mask !== 0;
      target.relaySats.forEach((rs) => {
        rs.enabled = ((mask >> rs.id) & 1) !== 0;
      });
      return { ok: true, satMask: target.satMask } as unknown as T;
    }

    case 'dongles.set_role': {
      const targetSerial = String(params.serial ?? d.serial);
      const target =
        [d, ...st.extraDongles].find((x) => x.serial === targetSerial) ?? d;
      const roleNum = Number(params.role ?? 0);
      target.storedRole = roleNum;
      target.role = roleNum === 1 ? 'repeater' : 'main';
      target.satId = Number(params.satId ?? 0);
      if (roleNum === 1) {
        target.mainBase = String(params.mainBase || d.netBase);
        target.satSynced = true;
        target.satMainRssi = -56;
      } else {
        target.mainBase = target.netBase;
        target.satSynced = false;
      }
      return { ok: true, role: target.role } as unknown as T;
    }

    case 'dongles.update_repeater_ota': {
      const satId = Number(params.satId ?? 0);
      const sat = d.relaySats.find((r) => r.id === satId);
      return startMockFlashJob(st, {
        steps: [
          {
            progress: 0.12,
            statusText: `正在通过主接收器连接中继槽 #${satId}...`,
            log: `[OTA] 目标主收 ${d.serial} · 中继槽 #${satId} (${sat?.autoSerial || 'Repeater'})`,
          },
          {
            progress: 0.42,
            statusText: '正在无线写入中继器备用固件分区 (42%)...',
            log: '[OTA] 使用镜像 holyiot_21017-bankB.bin (0x0038)',
          },
          {
            progress: 0.78,
            statusText: '正在无线写入中继器备用固件分区 (78%)...',
            log: '[OTA] 传输校验中，丢包重传 0 块',
          },
          {
            progress: 0.94,
            statusText: '正在提交分区并触发中继器重启...',
            log: '[OTA] BankUpdate 提交确认成功，中继器正在重启',
          },
        ],
        ok: true,
        finalStatusText: `中继槽 #${satId} 无线固件已升级至 0x0038`,
        finalLogs: [`[OTA] 中继槽 #${satId} (${sat?.autoSerial || 'Repeater'}) 升级完成`],
        onFinish: () => {
          if (sat) {
            sat.autoFirmware = 0x0038;
            sat.updateAvailable = false;
          }
        },
      }) as unknown as T;
    }

    case 'dongles.update_radio': {
      const slotIdx = Number(params.slot ?? 0);
      const sl = d.slots.find((s) => s.slot === slotIdx);
      const rx = st.telemetry.receivers.find((r) => r.slot === slotIdx);
      return startMockFlashJob(st, {
        steps: [
          {
            progress: 0.15,
            statusText: `正在通过接收器向槽位 S${slotIdx} 加载无线电固件...`,
            log: `[Radio] 目标槽位 S${slotIdx} (${sl?.serial || 'Tracker'}) · 镜像 doorman-radio-wm3.fw (0x6A00002D)`,
          },
          {
            progress: 0.48,
            statusText: `正在无线发送无线电分块 (48%)...`,
            log: '[Radio] 按 4 字节对齐分块发送中...',
          },
          {
            progress: 0.82,
            statusText: `正在无线发送无线电分块 (82%)...`,
            log: '[Radio] 数据发送完成，准备提交暂存区',
          },
          {
            progress: 0.95,
            statusText: '正在提交无线电固件并等待设备校验...',
            log: '[Radio] 签名校验通过，已切换至 0x6A00002D',
          },
        ],
        ok: true,
        finalStatusText: `槽位 S${slotIdx} 无线电固件已升级至 0x6A00002D`,
        finalLogs: [`[Radio] ${sl?.serial || `S${slotIdx}`} 无线电升级成功 (0x6A00002D)`],
        onFinish: () => {
          if (sl) {
            sl.radio = 0x6a00002d;
            sl.storedRadio = 0x6a00002d;
            sl.radioUpdate = false;
            sl.radioIncompatible = false;
          }
          if (rx) {
            rx.radio = 0x6a00002d;
            rx.radioOld = false;
            rx.radioIncompatible = false;
          }
        },
      }) as unknown as T;
    }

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
      const mockInstaller: InstallerStatus = {
        ...st.installer,
        runningRuntimes: [...st.runningRuntimes],
      };
      return mockInstaller as unknown as T;
    }

    case 'installer.set_steamvr': {
      const nextPath = String(params.steamvr ?? '').trim();
      if (nextPath) {
        st.installer.steamvrRoot = nextPath;
        st.installer.steamvrSaved = true;
        st.installer.steamvrValid = true;
      }
      return {
        ...st.installer,
        runningRuntimes: [...st.runningRuntimes],
      } as unknown as T;
    }

    case 'installer.pick_steamvr': {
      st.installer.steamvrSaved = true;
      st.installer.steamvrValid = true;
      return {
        ...st.installer,
        runningRuntimes: [...st.runningRuntimes],
        cancelled: false,
      } as unknown as T;
    }

    case 'installer.install': {
      st.installer.installed = true;
      st.installer.installedVersion = '1.3.8';
      st.installer.driverOutdated = false;
      st.installer.replaced = false;
      st.installer.driverRepairRequired = false;
      st.installer.hasStockBackup = true;
      const status: InstallerStatus = {
        ...st.installer,
        runningRuntimes: [...st.runningRuntimes],
      };
      return {
        logs: [
          `目标目录: ${st.installer.steamvrRoot}`,
          '已校验原厂驱动备份 (driver_lighthouse.stock.dll)',
          '已写入 XJBHouse 驱动 v1.3.8 并同步配置文件',
        ],
        status,
      } as unknown as T;
    }

    case 'installer.uninstall': {
      st.installer.installed = false;
      st.installer.installedVersion = '';
      st.installer.driverOutdated = false;
      st.installer.replaced = false;
      st.installer.driverRepairRequired = false;
      st.installer.hasStockBackup = false;
      const status: InstallerStatus = {
        ...st.installer,
        runningRuntimes: [...st.runningRuntimes],
      };
      return {
        logs: [
          `目标目录: ${st.installer.steamvrRoot}`,
          '已恢复 SteamVR 原厂 driver_lighthouse.dll',
        ],
        status,
      } as unknown as T;
    }

    case 'runtimes.list':
      return { running: [...st.runningRuntimes] } as unknown as T;

    case 'runtimes.close': {
      const approved = params.approvedRuntimes;
      if (!Array.isArray(approved) || st.runningRuntimes.some(name => !approved.includes(name))) {
        throw new Error('运行中的进程已变化，请重新确认');
      }
      const closed = [...st.runningRuntimes];
      st.runningRuntimes = [];
      emitWebEvent('xjb://telemetry-status', { connected: false });
      return { ok: true, closed } as unknown as T;
    }

    case 'firmware.scan_usb': {
      if (st.mockJob?.snapshot.running) {
        return { busy: true } as unknown as T;
      }
      return structuredClone(st.usbScan) as unknown as T;
    }

    case 'firmware.scan_all': {
      const allDongles = [d, ...st.extraDongles];
      return {
        firmwareFolder: 'C:\\Users\\demo\\AppData\\Local\\XJBHouse\\firmwares',
        packagedDongleVersion: 0x0038,
        minDongleVersion: 0x0036,
        xjbExtVersion: 2,
        hasLhbsImage: true,
        hasStockBaseImage: true,
        boards: structuredClone(st.usbScan.boards ?? []),
        baseStations: structuredClone(st.usbScan.baseStations ?? []),
        uf2Drives: structuredClone(st.usbScan.uf2Drives ?? []),
        dfuPorts: [...(st.usbScan.dfuPorts ?? [])],
        dfuDevices: structuredClone(st.usbScan.dfuDevices ?? []),
        slimevrReceivers: structuredClone(st.usbScan.slimevrReceivers ?? []),
        doormanDongles: allDongles.map((dg) => ({
          serial: dg.serial,
          label: `${dg.boardName} (${dg.serial})`,
          firmware: dg.firmware,
          boardId: dg.boardId,
          boardName: dg.boardName,
          bootloader: dg.bootloader,
          bank: dg.bank,
          banked: dg.bootloader !== 'valve_serial',
          nordicDfu: dg.bootloader === 'nordic_dfu',
          indexRadio: false,
          slots: dg.slotCount,
          needsUpdate: Boolean(dg.update?.available),
        })),
        wiredDevices: structuredClone(st.usbScan.wiredDevices ?? []),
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
            radioVersion: 0x6a00002d,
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
            radioVersion: 0x6a00002c,
            isDoormanRadio: true,
            needsUpdate: true,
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
    }

    case 'job.status': {
      const snapshot = pollMockFlashJob(st);
      const offset = params.logOffset;
      if (params.jobId === snapshot.jobId && typeof offset === 'number' &&
          Number.isSafeInteger(offset) && offset > 0 && offset <= snapshot.logs.length) {
        return { ...snapshot, logOffset: offset, logs: snapshot.logs.slice(offset) } as T;
      }
      return snapshot as T;
    }

    case 'firmware.flash_dongle_existing': {
      const serial = String(params.serial ?? d.serial);
      const blockedDongle = st.extraDongles.find((x) => x.serial === serial && x.update?.blocked);
      if (blockedDongle?.update?.blocked) {
        throw new Error(blockedDongle.update.blocked);
      }
      const updateRadios = params.updateRadios !== false;
      return startMockFlashJob(st, {
        steps: [
          {
            progress: 0.16,
            statusText: `正在核对接收器 ${serial} 硬件身份...`,
            log: `[Dongle] 目标接收器 ${d.boardName} (${serial}) · 当前 ${`0x${d.firmware.toString(16).toUpperCase().padStart(4, '0')}`}`,
          },
          ...(updateRadios
            ? [
                {
                  progress: 0.38,
                  statusText: '正在检查已配对槽位无线电版本...',
                  log: '[Dongle] 槽位 S1 无线电固件同步升级完成 (0x6A00002D)',
                },
              ]
            : []),
          {
            progress: 0.68,
            statusText: '正在写入双分区备用固件 (Bank 0)...',
            log: '[Dongle] 写入镜像 holyiot_21017-bankA.bin (0x0038, ext 2)',
          },
          {
            progress: 0.9,
            statusText: '正在等待目标接收器重启并核验身份...',
            log: `[Dongle] BankUpdate 提交完成，已释放旧 HID 句柄，等待重新枚举`,
          },
        ],
        ok: true,
        finalStatusText: `${d.boardName} (${serial}) 已升级至 0x0038 并通过核验`,
        finalLogs: [`${d.boardName} ${serial} 已就绪 (固件版本 0038, ext 2)`],
        onFinish: () => {
          d.firmware = 0x0038;
          d.update = {
            packaged: 0x0038,
            packagedExt: 2,
            ext: 2,
            available: false,
            blocked: '',
          };
          if (updateRadios) {
            d.slots.forEach((s) => {
              if (s.used && s.active) {
                s.radio = 0x6a00002d;
                s.storedRadio = 0x6a00002d;
                s.radioUpdate = false;
                s.radioIncompatible = false;
              }
            });
            st.telemetry.receivers.forEach((r) => {
              r.radio = 0x6a00002d;
              r.radioOld = false;
              r.radioIncompatible = false;
            });
          }
        },
      }) as unknown as T;
    }

    case 'firmware.flash_wired': {
      const restore = Boolean(params.restore);
      const serials = Array.isArray(params.serials) ? params.serials.map(String) : ['LHR-4B7A3AB9'];
      const targetSerial = serials[0] || 'LHR-4B7A3AB9';
      st.wiredFlashAttempts += 1;
      const simulateFirstFail = st.wiredFlashAttempts === 1 && targetSerial === 'LHR-4B7A3AB9';
      if (simulateFirstFail) {
        return startMockFlashJob(st, {
          steps: [
            {
              progress: 0.12,
              statusText: `${targetSerial}: 正在启动 lighthouse_watchman_update.exe...`,
              log: `Searching for device ${targetSerial}...`,
            },
            {
              progress: 0.35,
              statusText: `${targetSerial}: 正在通过 USB 写入无线电镜像...`,
              log: `Attempting to update ${targetSerial} (--target=nrf52)...`,
            },
            {
              progress: 0.68,
              statusText: `${targetSerial}: 等待设备应用固件并重启...`,
              log: 'Sending firmware image to nRF52 radio...',
            },
            {
              progress: 0.85,
              statusText: `${targetSerial}: 等待设备重新连接...`,
              log: 'Waiting for firmware to apply update...',
            },
          ],
          ok: false,
          error: `${targetSerial}: 设备重连后停留在 Bootloader 模式 (28de:2301)，固件未提交成功`,
          finalStatusText: `${targetSerial}: 刷写失败`,
          finalLogs: [
            'Device reconnected in the wrong mode',
            `[复检] 检测到设备 ${targetSerial} 处于 Watchman v3 Bootloader (VID 28DE / PID 2301)`,
            `Valve Index Controller (${targetSerial}): 失败 - 设备停留在 Bootloader 模式`,
          ],
        }) as unknown as T;
      }

      return startMockFlashJob(st, {
        steps: [
          {
            progress: 0.15,
            statusText: `${targetSerial}: 正在准备纯 ASCII 临时固件路径...`,
            log: `[F3] 已复制镜像到纯英文临时路径 C:\\ProgramData\\xjbhouse\\tmp\\radio-wm3.fw`,
          },
          {
            progress: 0.45,
            statusText: `${targetSerial}: 正在写入${restore ? '原厂' : ' XJBHouse '}无线电固件...`,
            log: `Attempting to update ${targetSerial} (--target=nrf52)...`,
          },
          {
            progress: 0.78,
            statusText: `${targetSerial}: 等待设备应用更新并重新连接...`,
            log: 'Waiting for firmware to apply update...',
          },
          {
            progress: 0.94,
            statusText: `${targetSerial}: 正在复检 USB 应用态枚举...`,
            log: 'Successfully updated firmware.',
          },
        ],
        ok: true,
        finalStatusText: `${targetSerial}: 已确认设备运行目标版本。`,
        wiredChecks: serials.flatMap(serial => {
          const w = st.usbScan.wiredDevices?.find(d => d.serial === serial);
          if (!w) return [];
          const t10 = w.family === 'tracker10';
          const expected = restore ? (t10 ? 1497924533 : 1562882729)
            : (w.packagedRadioVersion || (t10 ? 0x0a00001f : 0x6a00002e));
          return [{ serial, pid: w.pid, hwid: w.hwid, expected, observed: expected, restore, state: 'verified' as const }];
        }),
        finalLogs: [
          'Done',
          `[复检] ${targetSerial} 已回到应用态 PID 0x2300，无 28de:2301 残留`,
        ],
        onFinish: () => {
          st.usbScan.wiredDevices = (st.usbScan.wiredDevices ?? []).map((w) => {
            if (!serials.includes(w.serial)) return w;
            const isT10 = w.family === 'tracker10';
            const pkgVer = w.packagedRadioVersion || (isT10 ? 0x0a00001f : 0x6a00002e);
            return restore
              ? {
                  ...w,
                  radioVersion: isT10 ? 1497924533 : 1562882729,
                  isDoormanRadio: false,
                  packagedRadioVersion: pkgVer,
                  radioNeedsUpdate: false,
                }
              : {
                  ...w,
                  radioVersion: pkgVer,
                  isDoormanRadio: true,
                  packagedRadioVersion: pkgVer,
                  radioNeedsUpdate: false,
                };
          });
        },
      }) as unknown as T;
    }

    case 'firmware.exit_wired_bootloader': {
      return startMockFlashJob(st, {
        steps: [
          {
            progress: 0.25,
            statusText: '正在检查 Watchman v3 Bootloader 设备...',
            log: '[Bootloader] 检测到 1 台 28de:2301 设备，准备执行 lighthouse_watchman_update -Rw3',
          },
          {
            progress: 0.65,
            statusText: '已发送退出 Bootloader 指令，等待设备重启...',
            log: 'Rebooting Watchman v3 bootloader into application mode...',
          },
          {
            progress: 0.92,
            statusText: '正在复检 USB 设备枚举状态...',
            log: 'Device reconnected in application mode (PID 0x2300)',
          },
        ],
        ok: true,
        finalStatusText: 'Watchman v3 设备已成功退出 Bootloader 模式',
        finalLogs: ['[Bootloader] 28de:2301 已清除，设备恢复正常'],
        onFinish: () => {
          st.usbScan.wiredDevices = (st.usbScan.wiredDevices ?? []).filter((w) => !w.bootloader);
        },
      }) as unknown as T;
    }

    case 'firmware.flash_dongle_uf2': {
      const mount = String(params.driveMount ?? 'E:\\');
      return startMockFlashJob(st, {
        steps: [
          {
            progress: 0.2,
            statusText: `正在校验 UF2 刷机盘 (${mount}) 布局...`,
            log: `[UF2] 使用固件包: promicro_nrf52840-sd.zip`,
          },
          {
            progress: 0.6,
            statusText: '正在写入 UF2 分区 (最后 8KiB 按 512B 逐块写入)...',
            log: `[UF2] 写入 ${mount}NEW.UF2 (末块复位容错已启用)`,
          },
          {
            progress: 0.9,
            statusText: '正在等待新 Doorman 接收器上线核验...',
            log: '[UF2] 末块写入后设备自动复位，等待 HID 重新枚举',
          },
        ],
        ok: true,
        finalStatusText: 'ProMicro nRF52840 已刷入 Doorman 0x0038 并上线',
        finalLogs: ['ProMicro nRF52840 F1A2B3C4 已就绪 (固件版本 0038)'],
        onFinish: () => {
          st.usbScan.uf2Drives = (st.usbScan.uf2Drives ?? []).filter((u) => u.mount !== mount);
        },
      }) as unknown as T;
    }

    case 'firmware.flash_dongle_dfu': {
      const port = String(params.port ?? 'COM7');
      return startMockFlashJob(st, {
        steps: [
          {
            progress: 0.2,
            statusText: `正在打开 Nordic DFU 串口 (${port})...`,
            log: `[DFU] 使用固件包: holyiot_21017.zip · 端口 ${port}`,
          },
          {
            progress: 0.65,
            statusText: '正在通过串口 DFU 刷写固件...',
            log: '[DFU] 传输 HEX 镜像至基址 0x1000...',
          },
          {
            progress: 0.9,
            statusText: '正在等待 Doorman 接收器重启并核验身份...',
            log: '[DFU] 串口刷写完成，等待 HID 枚举',
          },
        ],
        ok: true,
        finalStatusText: `Nordic DFU (${port}) 已刷入 Doorman 0x0038 并上线`,
        finalLogs: ['Holyiot 21017 DFU 刷写并核验完成 (固件版本 0038)'],
        onFinish: () => {
          st.usbScan.dfuDevices = (st.usbScan.dfuDevices ?? []).filter((x) => x.port !== port);
          st.usbScan.dfuPorts = (st.usbScan.dfuPorts ?? []).filter((p) => p !== port);
        },
      }) as unknown as T;
    }

    case 'firmware.flash_slimevr': {
      const port = String(params.port ?? 'COM9');
      return startMockFlashJob(st, {
        steps: [
          {
            progress: 0.2,
            statusText: `正在向 SlimeVR 接收器 (${port}) 发送进入 DFU 指令...`,
            log: `[SlimeVR] 目标 ${port} (SlimeVR nRF52840 Dongle)`,
          },
          {
            progress: 0.6,
            statusText: '已进入 UF2 刷机模式，正在写入 Doorman 固件...',
            log: '[SlimeVR] 使用固件包: promicro_nrf52840-sd.zip',
          },
          {
            progress: 0.9,
            statusText: '正在等待新 Doorman 接收器上线核验...',
            log: '[SlimeVR] 设备已重启并枚举为 Doorman Dongle',
          },
        ],
        ok: true,
        finalStatusText: 'SlimeVR 接收器已一键转为 Doorman (0x0038)',
        finalLogs: ['SlimeVR nRF52840 已就绪 (固件版本 0038)'],
        onFinish: () => {
          st.usbScan.slimevrReceivers = (st.usbScan.slimevrReceivers ?? []).filter(
            (s) => s.port !== port,
          );
        },
      }) as unknown as T;
    }

    case 'firmware.flash_basestation': {
      const restore = Boolean(params.restore);
      const mount = String(params.driveMount ?? 'F:\\');
      const chosenImg = restore
        ? 'lighthouse_tx_htc_2_0-436.bin'
        : 'lhbs-v1-4bs-35680a1.bin';
      return startMockFlashJob(st, {
        steps: [
          {
            progress: 0.25,
            statusText: `正在校验 1.0 基站刷机盘 (${mount})...`,
            log: `[BaseStation] 选定固件镜像: ${chosenImg}`,
          },
          {
            progress: 0.72,
            statusText: '正在写入 firmware.bin 至 CRP DISABLD 分区...',
            log: `[BaseStation] 正在写入 ${mount}firmware.bin (65536 bytes)`,
          },
          {
            progress: 0.95,
            statusText: '正在刷新磁盘缓存并校验写入字节...',
            log: '[BaseStation] 写入与同步刷盘完成',
          },
        ],
        ok: true,
        finalStatusText: restore
          ? `1.0 基站已还原原厂固件 (${chosenImg})`
          : `1.0 基站已刷入四基站固件 (${chosenImg})`,
        finalLogs: [`[BaseStation] 完成: ${chosenImg}`],
      }) as unknown as T;
    }

    case 'firmware.flash_ota_batch': {
      const connected = [d, ...st.extraDongles];
      const available = collectOtaItems(connected, st.wiredPair);
      const selected = params.targets as ReturnType<typeof otaCommandTarget>[];
      if (!Array.isArray(selected) || !selected.length) throw new Error('请选择至少一台可升级设备');
      const items = available.filter(item => selected.some(target => {
        const expected = otaCommandTarget(item);
        return Object.entries(expected).every(([key, value]) => Reflect.get(target, key) === value);
      }));
      if (items.length !== selected.length) throw new Error('设备绑定已变化，请刷新');
      return startMockFlashJob(st, {
        steps: items.map((item, i) => ({ progress: (i + 0.7) / items.length, statusText: `${i + 1}/${items.length} · ${item.label}`, log: `${item.serial} · ${item.label} · 正在升级` })),
        ok: true, finalStatusText: `已确认升级 ${items.length} 台，待开机 0 台，已跳过 0 台`,
        finalLogs: items.map(item => item.label + ' · 已验证版本'),
        onFinish: () => {
          for (const item of items) {
            const owner = connected.find(x => x.serial === item.serial)!;
            if (item.kind === 'receiver' && owner.update) {
              owner.firmware = item.next; owner.update.ext = owner.update.packagedExt; owner.update.available = false;
            } else if (item.kind === 'repeater') {
              const relay = owner.relaySats.find(x => x.id === item.satId)!;
              relay.autoFirmware = item.next; relay.updateAvailable = false;
            } else if (item.kind === 'tracker') {
              const slot = owner.slots.find(x => x.slot === item.slot)!;
              slot.radio = slot.storedRadio = item.next; slot.radioUpdate = slot.radioIncompatible = false;
              const rx = st.telemetry.receivers.find(x => x.slot === item.slot && x.connected === item.deviceSerial);
              if (rx) { rx.radio = item.next; rx.radioOld = rx.radioIncompatible = false; }
            }
          }
        },
      }) as unknown as T;
    }

    case 'firmware.flash_wireless':
      return startMockFlashJob(st, {
        steps: [
          {
            progress: 0.35,
            statusText: '正在无线写入设备无线电固件...',
            log: '[Wireless] 正在发送分块...',
          },
          {
            progress: 0.85,
            statusText: '正在提交暂存区...',
            log: '[Wireless] 提交校验通过',
          },
        ],
        ok: true,
        finalStatusText: '无线设备固件已暂存',
        finalLogs: ['无线设备无线电刷写完成'],
      }) as unknown as T;

    case 'spacecalib.external_status':
      return { ...st.extCalib } as unknown as T;

    case 'spacecalib.set_external_enabled': {
      const en = Boolean(params.enabled);
      const killed = !en && st.extCalib.processRunning ? 1 : 0;
      st.extCalib.enabled = en;
      st.extCalib.autolaunchEnabled = en;
      if (!en) st.extCalib.processRunning = false;
      st.extCalib.disabledByXjb = !en;
      return {
        enabled: en,
        autolaunchEnabled: en,
        processRunning: st.extCalib.processRunning,
        killedProcesses: killed,
        disabledByXjb: !en,
        needsRestart: false,
      } as unknown as T;
    }

    case 'spacecalib.get_saved_config':
      return { ...st.savedSpaceCalib } as unknown as T;

    case 'spacecalib.update_saved_config': {
      const sv = st.savedSpaceCalib;
      if (params.profileId && params.profileId !== sv.profileId) throw new Error('Headset changed');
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

    case 'ble.plan_channels':
    case 'ble.auto_resolve_channels': {
      const bases = (params.bases ?? []) as TelemetryState['bases'];
      const now = Number(params.time);
      const occupied = new Set<number>();
      const owners = Array.from({ length: 17 }, () => [] as string[]);
      for (const b of bases) {
        const ch = Number(b.channel);
        if (!b.lh2 || !Number.isInteger(ch) || ch < 1 || ch > 16) continue;
        occupied.add(ch);
        if (b.seen && b.channelObservedAt != null && b.channelObservedAt >= 0 &&
            b.channelObservedAt <= now && now - b.channelObservedAt <= 30) owners[ch].push(b.serial);
      }
      const free = Array.from({ length: 16 }, (_, i) => i + 1).filter((ch) => !occupied.has(ch));
      const moves = owners.flatMap((ids, from) => ids.sort().slice(1).map((serial) => ({ serial, from })));
      return { moved: moves.slice(0, free.length).map((m, i) => ({ ...m, to: free[i] })) } as T;
    }

    case 'ble.set_base_channel': {
      const serial = String(params.serial ?? '');
      const to = Number(params.to ?? 0);
      const base = st.telemetry.bases.find((b) => b.serial === serial);
      if (base && to >= 1 && to <= 16) {
        base.channel = to;
        base.mode = String(to);
        emitWebEvent('xjb://telemetry-state', cloneMockTelemetry(st.telemetry));
      }
      return { ok: true, serial, channel: to } as unknown as T;
    }

    case 'tracking.get_saved_config':
      return readMockTrackingConfig(st) as unknown as T;

    case 'tracking.update_saved_config': {
      const updated = applyMockTrackingPatch(st, params);
      emitWebEvent('xjb://telemetry-state', cloneMockTelemetry(st.telemetry));
      return updated as unknown as T;
    }

    case 'facetracking.get_saved_config':
      return structuredClone(st.savedFaceTracking) as unknown as T;

    case 'facetracking.update_saved_config': {
      applyMockFaceTrackingCommand(st, params);
      emitWebEvent('xjb://telemetry-state', cloneMockTelemetry(st.telemetry));
      return structuredClone(st.savedFaceTracking) as unknown as T;
    }

    case 'devicetype.scan':
      return {
        devices: st.deviceTypes.map((item) => ({ ...item })),
        backupDir: 'C:\\Users\\demo\\AppData\\Local\\XJBHouse\\device-type-backups',
      } as T;

    case 'devicetype.convert': {
      const serial = String(params.serial ?? '');
      const to = params.to === 'controller' ? 'controller' : 'tracker';
      const entry = st.deviceTypes.find((item) => item.serial === serial);
      return startMockFlashJob(st, {
        steps: [
          {
            progress: 0.28,
            statusText: `正在备份 ${serial} 原厂设备配置...`,
            log: `[DeviceType] 已备份 ${serial} JSON 至 device-type-backups`,
          },
          {
            progress: 0.72,
            statusText: `正在写入新设备类型 (${to === 'tracker' ? '追踪器' : '手柄'})...`,
            log: `[DeviceType] 正在更新 ${serial} device_class -> ${to}`,
          },
        ],
        ok: true,
        finalStatusText: `${serial} 已切换为${to === 'tracker' ? '追踪器' : '手柄'}`,
        finalLogs: [`[DeviceType] ${serial} 转换并校验完成`],
        onFinish: () => {
          if (entry) entry.kind = to;
        },
      }) as unknown as T;
    }

    default:
      throw new Error(`浏览器预览未实现桥接方法 ${method}`);
  }
}

function applyMockFaceTrackingCommand(
  st: WebPreviewState,
  payload: Record<string, unknown>,
): void {
  const cfg = st.savedFaceTracking;
  const ft = st.telemetry.faceTracking;
  const action = String(payload.action ?? '');
  if (action === 'set_tuning') {
    const scope = String(payload.scope ?? 'global');
    const patch =
      payload.tuning && typeof payload.tuning === 'object'
        ? (payload.tuning as Partial<FaceTuningParams>)
        : (payload as Partial<FaceTuningParams>);
    if (scope === 'avatar') {
      const avId = String(payload.avatarId ?? ft?.avatarId ?? '');
      if (avId) {
        cfg.avatarOverrides[avId] = {
          ...(cfg.avatarOverrides[avId] ?? cfg.globalTuning),
          ...patch,
        };
      }
    } else {
      cfg.globalTuning = { ...cfg.globalTuning, ...patch };
    }
  } else if (action === 'clear_avatar_override') {
    const avId = String(payload.avatarId ?? ft?.avatarId ?? '');
    if (avId) delete cfg.avatarOverrides[avId];
  } else if (action === 'reset_tuning') {
    const base: FaceTuningParams = {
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
    const scope = String(payload.scope ?? 'global');
    const avId = String(payload.avatarId ?? ft?.avatarId ?? '');
    if (scope === 'avatar' && avId) cfg.avatarOverrides[avId] = base;
    else cfg.globalTuning = base;
  } else if (action === 'set_paused') {
    cfg.paused = typeof payload.paused === 'boolean' ? payload.paused : !cfg.paused;
  } else if (action === 'set_custom_rules' && Array.isArray(payload.customRules)) {
    cfg.customRules = payload.customRules as FaceCustomRule[];
  } else {
    const src =
      payload.config && typeof payload.config === 'object'
        ? (payload.config as Partial<FaceTrackingConfig>)
        : (payload as Partial<FaceTrackingConfig>);
    if (typeof src.enabled === 'boolean') cfg.enabled = src.enabled;
    if (typeof src.eyeEnabled === 'boolean') cfg.eyeEnabled = src.eyeEnabled;
    if (typeof src.faceEnabled === 'boolean') cfg.faceEnabled = src.faceEnabled;
    if (
      src.sourceMode === 'auto' ||
      src.sourceMode === 'vd' ||
      src.sourceMode === 'steamlink' ||
      src.sourceMode === 'pico' ||
      src.sourceMode === 'pico_space_pro' ||
      src.sourceMode === 'mobile' ||
      src.sourceMode === 'diy' ||
      src.sourceMode === 'osc'
    ) {
      cfg.sourceMode = src.sourceMode as FaceSourceMode;
    }
    if (
      src.eyeSource === 'auto' ||
      src.eyeSource === 'vd' ||
      src.eyeSource === 'steamlink' ||
      src.eyeSource === 'pico' ||
      src.eyeSource === 'pico_space_pro' ||
      src.eyeSource === 'mobile' ||
      src.eyeSource === 'etvr' ||
      src.eyeSource === 'osc' ||
      src.eyeSource === 'none'
    ) {
      cfg.eyeSource = src.eyeSource as FaceEyeSource;
    }
    if (
      src.faceSource === 'auto' ||
      src.faceSource === 'vd' ||
      src.faceSource === 'steamlink' ||
      src.faceSource === 'pico' ||
      src.faceSource === 'mobile' ||
      src.faceSource === 'babble' ||
      src.faceSource === 'osc' ||
      src.faceSource === 'none'
    ) {
      cfg.faceSource = src.faceSource as FaceMouthSource;
    }
    if (typeof src.oscOutHost === 'string' && src.oscOutHost) cfg.oscOutHost = src.oscOutHost;
    if (typeof src.oscOutPort === 'number') cfg.oscOutPort = src.oscOutPort;
    if (typeof src.steamLinkPort === 'number') cfg.steamLinkPort = src.steamLinkPort;
    if (typeof src.picoPort === 'number') cfg.picoPort = src.picoPort;
    if (typeof src.customOscInPort === 'number') cfg.customOscInPort = src.customOscInPort;
    if (typeof src.liveLinkPort === 'number') cfg.liveLinkPort = src.liveLinkPort;
    if (typeof src.meowFacePort === 'number') cfg.meowFacePort = src.meowFacePort;
    if (typeof src.babblePort === 'number') cfg.babblePort = src.babblePort;
    if (typeof src.customOscAllowLan === 'boolean') cfg.customOscAllowLan = src.customOscAllowLan;
    if (typeof src.sendVrcNativeEye === 'boolean') cfg.sendVrcNativeEye = src.sendVrcNativeEye;
    if (typeof src.picoSteamVrEyeGaze === 'boolean') cfg.picoSteamVrEyeGaze = src.picoSteamVrEyeGaze;
    if (typeof src.autoCloseOnOffHead === 'boolean') cfg.autoCloseOnOffHead = src.autoCloseOnOffHead;
    if (typeof src.binaryEncoding === 'boolean') cfg.binaryEncoding = src.binaryEncoding;
    if (typeof src.usePerAvatarConfig === 'boolean') cfg.usePerAvatarConfig = src.usePerAvatarConfig;
    if (typeof src.paused === 'boolean') cfg.paused = src.paused;
    if (typeof src.maxSendHz === 'number') cfg.maxSendHz = src.maxSendHz;
    if (Array.isArray(src.customRules)) cfg.customRules = src.customRules;
  }

  if (ft) {
    ft.enabled = cfg.enabled;
    ft.paused = cfg.paused;
    ft.sourceMode = cfg.sourceMode;
    const eyeResolved = !cfg.enabled
      ? 'none'
      : cfg.eyeSource && cfg.eyeSource !== 'auto'
        ? cfg.eyeSource === 'etvr'
          ? 'osc'
          : cfg.eyeSource === 'mobile'
            ? 'livelink'
            : cfg.eyeSource
        : cfg.sourceMode === 'auto'
          ? 'vd'
          : cfg.sourceMode === 'mobile'
            ? 'livelink'
            : cfg.sourceMode === 'diy'
              ? 'osc'
              : cfg.sourceMode;
    const faceResolved = !cfg.enabled
      ? 'none'
      : cfg.faceSource && cfg.faceSource !== 'auto'
        ? cfg.faceSource === 'mobile'
          ? 'livelink'
          : cfg.faceSource
        : cfg.sourceMode === 'auto'
          ? 'vd'
          : cfg.sourceMode === 'pico_space_pro'
            ? 'pico'
            : cfg.sourceMode === 'mobile'
              ? 'livelink'
              : cfg.sourceMode === 'diy'
                ? 'babble'
                : cfg.sourceMode;
    ft.activeEyeSource = eyeResolved;
    ft.activeFaceSource = faceResolved;
    ft.activeSource =
      eyeResolved === 'none' && faceResolved === 'none'
        ? 'none'
        : eyeResolved === 'none'
          ? faceResolved
          : faceResolved === 'none' || eyeResolved === faceResolved
            ? eyeResolved
            : `${eyeResolved}+${faceResolved}`;
    ft.usingAvatarOverride = Boolean(
      cfg.usePerAvatarConfig && ft.avatarId && cfg.avatarOverrides[ft.avatarId],
    );
    ft.config = structuredClone(cfg);
  }
}

const mockHeadsets = new Map<string, {
  saved: WebPreviewState['savedSpaceCalib'];
  calibration: TelemetryState['spaceCalib'];
  room: TelemetryState['room'];
  moved?: boolean;
  multiple?: boolean;
  dismissed?: boolean;
}>();
let profileGeneration = 1;
function mockHeadset(st: WebPreviewState, command: Record<string, unknown>) {
  const settings = st.telemetry.settings!;
  const current = settings.headsetProfile;
  if (!current?.connected || command.token !== current.token) throw new Error('Headset changed');
  const name = String(command.name ?? '').trim();
  if (command.action === 'edit') {
    if (current.id !== command.profileId || !name) throw new Error('Invalid headset');
    settings.headsetProfile = {
      ...current, name,
      choices: current.choices.map(c => c.id === current.id ? { ...c, name } : c),
    };
    st.savedSpaceCalib.profileName = name;
    return;
  }
  const choices = [...current.choices];
  if (current.id) mockHeadsets.set(current.id, structuredClone({
    saved: st.savedSpaceCalib, calibration: st.telemetry.spaceCalib, room: st.telemetry.room,
    moved: current.moved, multiple: current.multiple, dismissed: current.dismissed,
  }));
  let id = String(command.profileId);
  if (command.action === 'create' && name) {
    id = 'H' + String(choices.length + 1).padStart(5, '0');
    choices.push({ id, name });
    const saved = {
      enabled: true, autoApply: true, speed: 'normal' as const, refSerial: 'hmd', targetSerial: '',
      continuous: false, contTrackerSerial: '', hideHeadTracker: false, profileId: id, profileName: name,
    };
    const sc = st.telemetry.spaceCalib;
    mockHeadsets.set(id, {
      saved, room: { ...st.telemetry.room, resets: 0, epoch: 0 },
      calibration: sc && { ...sc, state: 'idle', progress: 0, samplesCollected: 0, mountLearned: false,
        rmsErrorMm: 0, staticSaved: false, continuousSaved: false, qualityHint: '', liveOffsetMm: null,
        manual: { xCm: 0, yCm: 0, zCm: 0, yawDeg: 0, pitchDeg: 0, rollDeg: 0, scalePct: 100 } },
    });
  }
  const choice = choices.find(c => c.id === id);
  const data = mockHeadsets.get(id);
  if (!choice || !data) throw new Error('Invalid headset');
  clearMockCalibTimer();
  st.telemetry.room = data.room;
  st.telemetry.spaceCalib = data.calibration;
  st.savedSpaceCalib = data.saved;
  syncMockSpaceCalibFromSaved(st);
  settings.headsetProfile = { ...current, ...choice, choices, manual: choices.length > 1,
    token: id + '/' + (++profileGeneration), moved: data.moved, multiple: data.multiple, dismissed: data.dismissed };
}

export function mockHandleTelemetryCmd(command: Record<string, unknown>): number {
  const st = getWebPreviewState();
  const sc = st.telemetry.spaceCalib;
  const sv = st.savedSpaceCalib;
  const profile = st.telemetry.settings?.headsetProfile;
  if (command.profileToken && command.profileToken !== profile?.token) throw new Error('Headset changed');
  if (command.cmd === 'headsetProfile') {
    mockHeadset(st, command);
    emitWebEvent('xjb://telemetry-state', cloneMockTelemetry(st.telemetry));
    return 1;
  }
  if (command.cmd === 'faceTracking') {
    applyMockFaceTrackingCommand(st, command);
    emitWebEvent('xjb://telemetry-state', cloneMockTelemetry(st.telemetry));
    return 1;
  }
  if (command.cmd === 'pair') {
    if (!command.receiver) throw new Error('no receiver');
    const stock = st.telemetry.receivers.find(r => r.kind === 'watchman' && r.serial === command.receiver);
    if (stock) {
      if (stock.connected || stock.linked) throw new Error('receiver in use');
      return 1;
    }
    const target = mockPair(st, command.receiver, Number(command.seconds ?? 30));
    st.telemetry.dongles = [
      ...(st.telemetry.dongles ?? []).filter(d => d.serial !== target.serial),
      { serial: target.serial, role: target.role, netBase: target.netBase, pairing: target.pairing },
    ];
    emitWebEvent('xjb://telemetry-state', cloneMockTelemetry(st.telemetry));
    return 1;
  }
  if (command.cmd === 'repeaterMode') {
    const targetSerial = String(command.receiver ?? st.dongle.serial);
    const target = [st.dongle, ...st.extraDongles].find((x) => x.serial === targetSerial) ?? st.dongle;
    const en = Boolean(command.enabled);
    target.repeaterEnabled = en;
    if (!en && target.role === 'repeater') {
      target.role = 'main';
      target.storedRole = 0;
      target.autoRepeater = false;
      target.satSynced = false;
    }
    return 1;
  }
  if (command.cmd === 'repeaters') {
    const targetSerial = String(command.receiver ?? st.dongle.serial);
    const target = [st.dongle, ...st.extraDongles].find((x) => x.serial === targetSerial) ?? st.dongle;
    const mask = Number(command.mask ?? target.satMask) & 0x03;
    target.satMask = mask;
    target.relaying = mask !== 0;
    target.relaySats.forEach((rs) => {
      rs.enabled = ((mask >> rs.id) & 1) !== 0;
    });
    return 1;
  }
  if (command.cmd === 'repeaterRole') {
    const targetSerial = String(command.receiver ?? st.dongle.serial);
    const target = [st.dongle, ...st.extraDongles].find((x) => x.serial === targetSerial) ?? st.dongle;
    const roleNum = Number(command.role ?? 0);
    target.storedRole = roleNum;
    target.role = roleNum === 1 ? 'repeater' : 'main';
    target.satId = Number(command.satId ?? 0);
    target.satSynced = roleNum === 1;
    return 1;
  }
  if (command.cmd === 'baseStations') {
    const bs = st.telemetry.settings?.baseStations;
    if (bs) {
      if (typeof command.manage === 'boolean') bs.manage = command.manage;
      if (typeof command.autoPower === 'boolean') bs.autoPower = command.autoPower;
      if (command.sleep === 'off' || command.sleep === 'standby') bs.sleep = command.sleep;
      emitWebEvent('xjb://telemetry-state', cloneMockTelemetry(st.telemetry));
    }
    return 1;
  }
  if (command.cmd === 'basePower') {
    const bs = st.telemetry.settings?.baseStations;
    const serial = String(command.serial ?? '');
    const state = String(command.state ?? 'on');
    const target = bs?.stations?.find((s) => s.serial === serial || s.id === serial);
    if (target) {
      target.action = state === 'on' ? 'turned on' : state === 'standby' ? 'standby' : 'turned off';
      target.ok = true;
      target.error = '';
      emitWebEvent('xjb://telemetry-state', cloneMockTelemetry(st.telemetry));
    }
    return 1;
  }
  if (command.cmd === 'baseChannel') {
    const serial = String(command.serial ?? '');
    const ch = Number(command.channel ?? 0);
    const base = st.telemetry.bases.find((b) => b.serial === serial);
    if (base && ch >= 1 && ch <= 16) {
      base.channel = ch;
      base.mode = String(ch);
      emitWebEvent('xjb://telemetry-state', cloneMockTelemetry(st.telemetry));
    }
    return 1;
  }
  if (command.cmd === 'baseScan') {
    const bs = st.telemetry.settings?.baseStations;
    if (bs) {
      bs.scanning = true;
      emitWebEvent('xjb://telemetry-state', cloneMockTelemetry(st.telemetry));
      window.setTimeout(() => {
        bs.scanning = false;
        bs.scanned = true;
        emitWebEvent('xjb://telemetry-state', cloneMockTelemetry(st.telemetry));
      }, 600);
    }
    return 1;
  }
  if (command.cmd === 'updateRadio') {
    const rx = st.telemetry.receivers.find((r) => r.serial === String(command.receiver ?? ''));
    if (rx) {
      rx.update = 'sending';
      rx.updateProgress = 0.25;
      rx.updateError = '';
      emitWebEvent('xjb://telemetry-state', cloneMockTelemetry(st.telemetry));
      window.setTimeout(() => {
        rx.update = 'updating';
        rx.updateProgress = 0.62;
        emitWebEvent('xjb://telemetry-state', cloneMockTelemetry(st.telemetry));
      }, 420);
      window.setTimeout(() => {
        rx.update = 'committing';
        rx.updateProgress = 0.9;
        emitWebEvent('xjb://telemetry-state', cloneMockTelemetry(st.telemetry));
      }, 850);
      window.setTimeout(() => {
        rx.update = 'done';
        rx.updateProgress = 1;
        rx.radio = 0x6a00002d;
        rx.radioOld = false;
        rx.radioIncompatible = false;
        const sl = st.dongle.slots.find((s) => s.slot === rx.slot);
        if (sl) {
          sl.radio = 0x6a00002d;
          sl.storedRadio = 0x6a00002d;
          sl.radioUpdate = false;
          sl.radioIncompatible = false;
        }
        emitWebEvent('xjb://telemetry-state', cloneMockTelemetry(st.telemetry));
      }, 1300);
    }
    return 1;
  }
  if (command.cmd === 'spaceCalib' && sc) {
    const action = String(command.action ?? '');
    if (action === 'setPreferences') {
      if (typeof command.refSerial === 'string') sv.refSerial = command.refSerial;
      if (typeof command.targetSerial === 'string') sv.targetSerial = command.targetSerial;
      if (typeof command.hideHeadTracker === 'boolean') sv.hideHeadTracker = command.hideHeadTracker;
      if (command.speed === 'normal' || command.speed === 'fast' || command.speed === 'slow') sv.speed = command.speed;
      syncMockSpaceCalibFromSaved(st);
    } else if (action === 'setEnabled') {
      if (typeof command.enabled === 'boolean') sv.enabled = command.enabled;
      if (typeof command.autoApply === 'boolean') sv.autoApply = command.autoApply;
      syncMockSpaceCalibFromSaved(st);
    } else if (action === 'setContinuous') {
      const en = Boolean(command.enabled);
      sv.continuous = en;
      if (en || command.enableCalibration) sv.enabled = true;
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
      clearMockCalibTimer();
      sc.state = 'learning_mount';
      sc.mountLearned = false;
      sc.samplesCollected = 18;
      sc.samplesTarget = 90;
      sc.progress = 0.2;
      sc.qualityHint = '正在连续学习头显支架偏移，请缓慢左右转头、抬头低头与歪头';
      if (typeof window !== 'undefined') {
        mockCalibTimer = window.setInterval(() => {
          sc.samplesCollected = Math.min(sc.samplesTarget, sc.samplesCollected + 9);
          sc.progress = sc.samplesCollected / Math.max(1, sc.samplesTarget);
          if (sc.samplesCollected >= sc.samplesTarget) {
            clearMockCalibTimer();
            sc.mountLearned = true;
            sc.state = 'aligned';
            sc.liveOffsetMm = 1.2;
            sc.rmsErrorMm = 1.12;
            sc.axisCoveragePct = 94;
            sc.qualityGrade = 'excellent';
            sc.qualityHint = '支架学习完成，已进入实时连续对齐';
          }
          emitWebEvent('xjb://telemetry-state', cloneMockTelemetry(st.telemetry));
        }, 350);
      }
    } else if (action === 'startStatic') {
      clearMockCalibTimer();
      if (typeof command.refSerial === 'string') sc.refSerial = command.refSerial;
      if (typeof command.targetSerial === 'string') sc.targetSerial = command.targetSerial;
      sc.mode = 'static';
      sc.continuous = false;
      sv.continuous = false;
      sc.state = 'sampling';
      sc.qualityGrade = 'none';
      sc.needsMultiAxisHint = false;
      sc.qualityHint =
        !sc.refSerial || sc.refSerial === 'hmd' || sc.refSerial === st.telemetry.hmd?.serial
          ? '保持追踪器紧贴头显，缓慢左右转头、抬头低头与歪头'
          : '捏牢手柄与追踪器，在胸前小范围缓慢三轴翻腕转动';
      sc.lastError = '';
      sc.samplesCollected = 24;
      sc.samplesTarget = 150;
      sc.progress = 24 / 150;
      if (typeof window !== 'undefined') {
        mockCalibTimer = window.setInterval(() => {
          sc.samplesCollected = Math.min(sc.samplesTarget, sc.samplesCollected + 10);
          sc.progress = sc.samplesCollected / Math.max(1, sc.samplesTarget);
          if (sc.samplesCollected >= 60 && sc.samplesCollected < 90) {
            sc.needsMultiAxisHint = true;
            sc.qualityHint = '再多加一点抬头/低头与左右歪头（俯仰+翻滚），不要只水平转圈';
          } else {
            sc.needsMultiAxisHint = false;
            sc.qualityHint = '旋转覆盖良好，继续缓慢 8 字画圈直到采样完成';
          }
          if (sc.samplesCollected >= sc.samplesTarget) {
            clearMockCalibTimer();
            sc.state = 'aligned';
            sc.active = true;
            sc.rmsErrorMm = 1.15;
            sc.axisCoveragePct = 95;
            sc.qualityScore = 97;
            sc.qualityGrade = 'excellent';
            sc.qualityHint = '校准数据质量极佳，多轴覆盖充分，可长期稳定使用';
          }
          emitWebEvent('xjb://telemetry-state', cloneMockTelemetry(st.telemetry));
        }, 350);
      }
    } else if (action === 'cancel') {
      clearMockCalibTimer();
      sc.state = sc.rmsErrorMm > 0 ? 'aligned' : 'idle';
      sc.qualityGrade = sc.rmsErrorMm > 0 ? 'excellent' : 'none';
      sc.qualityHint = sc.rmsErrorMm > 0 ? '校准数据质量极佳，多轴覆盖充分，可长期稳定使用' : '';
      sc.needsMultiAxisHint = false;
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
    } else if (action === 'setExternalDriver') {
      return 1;
    } else if (action === 'clear') {
      sc.active = false;
      sc.mountLearned = false;
      sc.rmsErrorMm = 0;
      sc.liveOffsetMm = null;
      sc.state = 'idle';
    }
    emitWebEvent('xjb://telemetry-state', cloneMockTelemetry(st.telemetry));
    return 1;
  }
  if (command.cmd === 'renameTracker') {
    const serial = String(command.serial ?? '').trim();
    const name = String(command.name ?? '').trim();
    if (serial) {
      if (st.telemetry.settings) {
        const cur = (st.telemetry.settings.trackerNames as Record<string, string> | undefined) ?? {};
        const next = { ...cur };
        if (name) next[serial] = name;
        else delete next[serial];
        st.telemetry.settings.trackerNames = next;
      }
      const slot = st.dongle.slots.find((s) => s.serial === serial);
      if (slot) slot.nickname = name;
      emitWebEvent('xjb://telemetry-state', cloneMockTelemetry(st.telemetry));
    }
    return 1;
  }
  if (command.cmd === 'set' && typeof command.key === 'string' && st.telemetry.settings) {
    st.telemetry.settings[command.key] = command.value;
  } else if (command.cmd === 'setTrackingTuning') {
    applyMockTrackingPatch(st, { ...command, action: 'set_global' });
  } else if (command.cmd === 'setDeviceTuning') {
    applyMockTrackingPatch(st, { ...command, action: 'set_device' });
  } else if (command.cmd === 'clearDeviceTuning') {
    applyMockTrackingPatch(st, { ...command, action: 'clear_device' });
  } else if (command.cmd === 'record' && st.telemetry.settings) {
    st.telemetry.settings.recording = Boolean(command.on);
  } else if (command.cmd === 'calibrate') {
    emitWebEvent('xjb://telemetry-log', {
      type: 'log',
      t: Date.now() / 1000,
      level: 'info',
      serial: 'Room',
      text: `已执行校准指令 (${String(command.action ?? 'floorControllers')})`,
    });
    return 1;
  } else if (command.cmd === 'roomLayout' || command.cmd === 'resetRoom') {
    if ((command.action === 'current' || command.action === 'dismiss') && command.room !== st.telemetry.room.id) {
      throw new Error('房间已切换');
    }
    if (command.action === 'dismiss') {
      if (!profile?.moved) throw new Error('房间已切换');
      st.telemetry.settings!.headsetProfile = { ...profile, dismissed: true };
      emitWebEvent('xjb://telemetry-state', cloneMockTelemetry(st.telemetry));
      return 1;
    }
    if (profile) st.telemetry.settings!.headsetProfile = { ...profile, moved: false, dismissed: false, multiple: false };
    st.telemetry.room.resets += 1;
    st.telemetry.room.epoch += 1;
    st.telemetry.room.settleSigma = 0.0011;
    emitWebEvent('xjb://telemetry-log', {
      type: 'log',
      t: Date.now() / 1000,
      level: 'info',
      serial: st.telemetry.room.id,
      text: `已重置房间几何（当前 epoch #${st.telemetry.room.epoch}）`,
    });
  } else if (command.cmd === 'saveRecent' || command.cmd === 'saveReport') {
    const settings = st.telemetry.settings!;
    if (settings.reportBusy) throw new Error('正在生成报告…');
    settings.reportBusy = true;
    window.setTimeout(() => {
      settings.reportBusy = false;
      const count = Number((settings.report as {count:number})?.count ?? 0) + 1;
      settings.report = {count, path:'openhouse-report-preview-'+count+'.zip',error:''};
      emitWebEvent('xjb://telemetry-state', cloneMockTelemetry(st.telemetry));
    },700);
  } else if (command.cmd === 'powerOff') {
    const device = st.telemetry.devices.find(d => d.serial === command.serial);
    if (!device?.connected || !device.enabled || !['tracker', 'controller'].includes(device.role)) {
      throw new Error('Device cannot be powered off');
    }
    mockPowerOff(st, device.serial);
  } else if (command.cmd === 'pair' || command.cmd === 'identify') {
    return 1;
  } else {
    throw new Error(`浏览器预览未实现遥测指令 ${String(command.cmd)}`);
  }
  emitWebEvent('xjb://telemetry-state', cloneMockTelemetry(st.telemetry));
  return 1;
}
