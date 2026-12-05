import { popcount16, syncMockActiveMask, isMockHopTuningEqual, cloneMockDongle, cloneMockTelemetry, syncMockSpaceCalibFromSaved, getWebPreviewState, emitWebEvent, type WebPreviewState } from './state';
import type { FaceCustomRule, FaceSourceMode, FaceTrackingConfig, FaceTuningParams, InstallerStatus, TelemetryState } from '../types';

export function mockBridgeInvoke<T>(method: string, params: Record<string, unknown>): T {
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

    case 'dongles.update_repeater_ota':
      return { ok: true, message: '无线中继器 OTA 升级完成' } as unknown as T;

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
        packagedDongleVersion: 0x0038,
        minDongleVersion: 0x0036,
        xjbExtVersion: 1,
        hasLhbsImage: true,
        hasStockBaseImage: true,
        boards: [],
        baseStations: [],
        uf2Drives: [],
        dfuPorts: [],
        slimevrReceivers: [],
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
    case 'firmware.flash_slimevr':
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

    case 'facetracking.get_saved_config':
      return structuredClone(st.savedFaceTracking) as unknown as T;

    case 'facetracking.update_saved_config': {
      applyMockFaceTrackingCommand(st, params);
      emitWebEvent('xjb://telemetry-state', cloneMockTelemetry(st.telemetry));
      return structuredClone(st.savedFaceTracking) as unknown as T;
    }

    case 'devicetype.scan':
      return { devices: [], backupDir: '' } as T;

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
      src.sourceMode === 'osc'
    ) {
      cfg.sourceMode = src.sourceMode as FaceSourceMode;
    }
    if (typeof src.oscOutHost === 'string' && src.oscOutHost) cfg.oscOutHost = src.oscOutHost;
    if (typeof src.oscOutPort === 'number') cfg.oscOutPort = src.oscOutPort;
    if (typeof src.steamLinkPort === 'number') cfg.steamLinkPort = src.steamLinkPort;
    if (typeof src.picoPort === 'number') cfg.picoPort = src.picoPort;
    if (typeof src.customOscInPort === 'number') cfg.customOscInPort = src.customOscInPort;
    if (typeof src.sendVrcNativeEye === 'boolean') cfg.sendVrcNativeEye = src.sendVrcNativeEye;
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
    ft.activeSource = cfg.enabled
      ? cfg.sourceMode === 'auto'
        ? 'vd'
        : cfg.sourceMode
      : 'none';
    ft.usingAvatarOverride = Boolean(
      cfg.usePerAvatarConfig && ft.avatarId && cfg.avatarOverrides[ft.avatarId],
    );
    ft.config = structuredClone(cfg);
  }
}

export function mockHandleTelemetryCmd(command: Record<string, unknown>): number {
  const st = getWebPreviewState();
  const sc = st.telemetry.spaceCalib;
  const sv = st.savedSpaceCalib;
  if (command.cmd === 'faceTracking') {
    applyMockFaceTrackingCommand(st, command);
    emitWebEvent('xjb://telemetry-state', cloneMockTelemetry(st.telemetry));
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
      rx.update = 'updating';
      rx.updateProgress = 0.5;
      emitWebEvent('xjb://telemetry-state', cloneMockTelemetry(st.telemetry));
      window.setTimeout(() => {
        rx.update = 'done';
        rx.updateProgress = 1;
        rx.radioOld = false;
        rx.radioIncompatible = false;
        emitWebEvent('xjb://telemetry-state', cloneMockTelemetry(st.telemetry));
      }, 900);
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
      sc.qualityGrade = 'none';
      sc.needsMultiAxisHint = false;
      sc.qualityHint =
        !sc.refSerial || sc.refSerial === 'hmd' || sc.refSerial === st.telemetry.hmd?.serial
          ? '保持追踪器紧贴头显，缓慢左右转头、抬头低头与歪头'
          : '捏牢手柄与追踪器，在胸前小范围缓慢三轴翻腕转动';
      sc.lastError = '';
      sc.samplesCollected = 48;
      sc.samplesTarget = 150;
      sc.progress = 0.32;
    } else if (action === 'cancel') {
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
  if (command.cmd === 'set' && typeof command.key === 'string' && st.telemetry.settings) {
    st.telemetry.settings[command.key] = command.value;
  } else if (command.cmd === 'record' && st.telemetry.settings) {
    st.telemetry.settings.recording = Boolean(command.on);
  } else if (command.cmd === 'pair' || command.cmd === 'identify' || command.cmd === 'powerOff') {
    return 1;
  } else {
    throw new Error(`浏览器预览未实现遥测指令 ${String(command.cmd)}`);
  }
  emitWebEvent('xjb://telemetry-state', cloneMockTelemetry(st.telemetry));
  return 1;
}
