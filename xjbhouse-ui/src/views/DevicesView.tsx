import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BoltIcon, PowerIcon, TrashIcon, WifiIcon } from '@heroicons/react/20/solid';
import {
  callBridge,
  loadSharedBodyMap,
  saveSharedBodyMap,
  sendTelemetryCmd,
} from '../backend';
import {
  TARKOV_BODY_SLOTS,
  TARKOV_SLOT_BY_ID,
  TarkovBodyHud,
  matchSlotByNickname,
  type TarkovBodySlotId,
  type TarkovSlotStatus,
} from '../components/TarkovBodyHud';
import {
  HBadge,
  HButton,
  HCard,
  HConfirmDialog,
  HInput,
  HSelect,
  HSwitch,
} from '../components/ui';
import { RfAndTopologyRenderer } from '../render_rf';
import type {
  BridgeDongle,
  BridgeDongleSlot,
  SharedBodyMapEntry,
  SharedBodyMapPayload,
  TelemetryDevice,
  TelemetryReceiver,
  TelemetryState,
} from '../types';

const BODY_MAP_STORAGE_KEY = 'xjb-tarkov-body-map-v1';
const STOCK_LABEL_STORAGE_KEY = 'xjb-stock-body-names-v1';

function fmtFwHex(v: number): string {
  return v ? `0x${v.toString(16).toUpperCase().padStart(4, '0')}` : '--';
}

function lossHealthTone(lossPct: number): 'emerald' | 'amber' | 'rose' {
  if (lossPct < 1) return 'emerald';
  if (lossPct < 5) return 'amber';
  return 'rose';
}

function batteryTone(pct: number | null): 'emerald' | 'amber' | 'rose' | 'zinc' {
  if (pct === null) return 'zinc';
  if (pct >= 50) return 'emerald';
  if (pct >= 20) return 'amber';
  return 'rose';
}

function normalizeBattery(raw: number | null | undefined): number | null {
  if (raw === null || raw === undefined || !Number.isFinite(raw)) return null;
  const pct = raw <= 1 && !Number.isInteger(raw) ? Math.round(raw * 100) : Math.round(raw);
  return Math.max(0, Math.min(100, pct));
}

function pickFreeSatSlot(satMask: number): number {
  if ((satMask & (1 << 0)) === 0) return 0;
  if ((satMask & (1 << 1)) === 0) return 1;
  return 0;
}

function loadBodyMap(): Partial<Record<TarkovBodySlotId, string>> {
  try {
    const raw = window.localStorage.getItem(BODY_MAP_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return {};
    const out: Partial<Record<TarkovBodySlotId, string>> = {};
    for (const meta of TARKOV_BODY_SLOTS) {
      const val = parsed[meta.id];
      if (typeof val === 'string' && val.trim()) {
        out[meta.id] = val.trim();
      }
    }
    return out;
  } catch {
    return {};
  }
}

function saveBodyMap(map: Partial<Record<TarkovBodySlotId, string>>): void {
  try {
    window.localStorage.setItem(BODY_MAP_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore storage errors
  }
}

function loadStockLabels(): Record<string, string> {
  try {
    const raw = window.localStorage.getItem(STOCK_LABEL_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'string' && v.trim()) out[k] = v.trim();
    }
    return out;
  } catch {
    return {};
  }
}

function saveStockLabels(labels: Record<string, string>): void {
  try {
    window.localStorage.setItem(STOCK_LABEL_STORAGE_KEY, JSON.stringify(labels));
  } catch {
    // ignore storage errors
  }
}

interface ResolvedSlotTelemetry {
  device: TelemetryDevice | null;
  receiver: TelemetryReceiver | null;
  battery: number | null;
  charging: boolean;
}

function findReceiverForDevice(
  serial: string,
  liveState: TelemetryState | null,
): TelemetryReceiver | null {
  if (!liveState || !serial) return null;
  return (
    liveState.receivers.find(
      (r) =>
        (typeof r.connected === 'string' && r.connected === serial) || r.serial === serial,
    ) ?? null
  );
}

function resolveDeviceOptical(dv: TelemetryDevice | null): {
  opticalState?: 'ok' | 'coasting' | 'lost';
  seeingBases: number | null;
} {
  if (!dv || !dv.connected) return { seeingBases: null };
  const seeingCount =
    Array.isArray(dv.coverage) && dv.coverage.length > 0
      ? dv.coverage.filter((c) => c && c.frames > 0 && c.base).length
      : Array.isArray(dv.seeing) && dv.seeing.length > 0
        ? dv.seeing.filter(Boolean).length
        : dv.basesSeen;
  if (
    dv.valid &&
    dv.state === 'tracking' &&
    (dv.result === 'ok' || dv.result === 'running_ok' || seeingCount > 0)
  ) {
    return { opticalState: 'ok', seeingBases: seeingCount };
  }
  if (dv.state === 'coasting') {
    return { opticalState: 'coasting', seeingBases: seeingCount };
  }
  return { opticalState: 'lost', seeingBases: seeingCount };
}

function resolveSlotTelemetry(
  dongleSerial: string,
  sl: BridgeDongleSlot,
  liveState: TelemetryState | null,
): ResolvedSlotTelemetry {
  if (!liveState) return { device: null, receiver: null, battery: null, charging: false };
  const rx =
    liveState.receivers.find(
      (r) =>
        r.slot === sl.slot &&
        (r.serial === dongleSerial ||
          r.serial.startsWith(`${dongleSerial}:`) ||
          dongleSerial.includes(r.serial.split(':')[0] ?? '')),
    ) ?? null;
  let matchedSerial = sl.serial.trim();
  if (!matchedSerial && rx && typeof rx.connected === 'string' && rx.connected.trim()) {
    matchedSerial = rx.connected.trim();
  }
  const dv = matchedSerial
    ? (liveState.devices.find((d) => d.serial === matchedSerial) ?? null)
    : null;
  const finalRx = rx ?? (matchedSerial ? findReceiverForDevice(matchedSerial, liveState) : null);
  return {
    device: dv,
    receiver: finalRx,
    battery: normalizeBattery(dv?.battery),
    charging: Boolean(dv?.charging),
  };
}

interface DragPayload {
  itemKey: string;
  kind: 'doorman' | 'stock';
  dongleSerial?: string;
  slotIndex?: number;
  deviceSerial?: string;
  badge: string;
  label: string;
  battery: number | null;
}

export function DevicesView({
  isDark,
  dongles,
  selectedSerial,
  onSelectSerial,
  refreshDongles,
  telemetryConnected,
  liveState,
  rfRenderer,
  toast,
}: {
  isDark: boolean;
  dongles: BridgeDongle[];
  selectedSerial: string;
  onSelectSerial: (ser: string) => void;
  refreshDongles: () => Promise<void>;
  telemetryConnected: boolean;
  liveState: TelemetryState | null;
  rfRenderer: RfAndTopologyRenderer;
  toast: (msg: string, err?: boolean) => void;
}) {
  const topoCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const dongle = dongles.find((d) => d.serial === selectedSerial) ?? dongles[0] ?? null;

  const mainCandidates = dongles.filter(
    (x) =>
      x.serial !== dongle?.serial &&
      x.role === 'main' &&
      Boolean(x.netBase) &&
      x.netBase !== '00000000',
  );

  const [selectedMainSerial, setSelectedMainSerial] = useState('');
  const [manualMainMode, setManualMainMode] = useState(false);
  const [repMainHex, setRepMainHex] = useState('');
  const [repSatId, setRepSatId] = useState<number>(0);
  const [linkingRepeater, setLinkingRepeater] = useState(false);
  const [confirmForgetOpen, setConfirmForgetOpen] = useState(false);
  const [forgetTriggerEl, setForgetTriggerEl] = useState<HTMLElement | null>(null);

  const [bodyMap, setBodyMap] = useState<Partial<Record<TarkovBodySlotId, string>>>(() =>
    loadBodyMap(),
  );
  const [sharedMapLoaded, setSharedMapLoaded] = useState(false);
  const lastSyncedBodyJsonRef = useRef<string>('');
  const [stockLabels, setStockLabels] = useState<Record<string, string>>(() => loadStockLabels());

  // 挂载时从跨进程共享文件加载塔科夫部位映射（与 SteamVR Overlay 共用同一份配置）
  useEffect(() => {
    let cancelled = false;
    void loadSharedBodyMap().then((shared) => {
      if (cancelled) return;
      if (shared && shared.slots && typeof shared.slots === 'object') {
        const next: Partial<Record<TarkovBodySlotId, string>> = {};
        for (const meta of TARKOV_BODY_SLOTS) {
          const entry = shared.slots[meta.id];
          if (entry && typeof entry.itemKey === 'string' && entry.itemKey.trim()) {
            next[meta.id] = entry.itemKey.trim();
          }
        }
        lastSyncedBodyJsonRef.current = JSON.stringify(shared);
        saveBodyMap(next);
        setBodyMap(next);
      }
      setSharedMapLoaded(true);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // Pointer 拖拽状态
  const [activeDrag, setActiveDrag] = useState<DragPayload | null>(null);
  const [dragPos, setDragPos] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [hoverBodySlot, setHoverBodySlot] = useState<TarkovBodySlotId | null>(null);
  const pendingDragRef = useRef<{
    payload: DragPayload;
    startX: number;
    startY: number;
    started: boolean;
  } | null>(null);

  const targetMain =
    mainCandidates.find((m) => m.serial === selectedMainSerial) ?? mainCandidates[0] ?? null;
  const mainCandidateKey = mainCandidates.map((m) => m.serial).join('|');

  useEffect(() => {
    if (mainCandidates.length === 0) {
      if (selectedMainSerial) setSelectedMainSerial('');
      return;
    }
    if (!mainCandidates.some((m) => m.serial === selectedMainSerial)) {
      setSelectedMainSerial(mainCandidates[0].serial);
    }
  }, [mainCandidateKey, selectedMainSerial]);

  const prevAutoPickRef = useRef<{ pairKey: string; mask: number } | null>(null);
  useEffect(() => {
    if (!targetMain) return;
    const pairKey = `${dongle?.serial ?? ''}:${targetMain.serial}`;
    const prev = prevAutoPickRef.current;
    prevAutoPickRef.current = { pairKey, mask: targetMain.satMask };
    if (!prev || prev.pairKey !== pairKey) {
      setRepSatId(pickFreeSatSlot(targetMain.satMask));
    } else if (prev.mask !== targetMain.satMask) {
      setRepSatId((cur) => {
        const curOccupied = ((targetMain.satMask >> cur) & 1) !== 0;
        return curOccupied ? pickFreeSatSlot(targetMain.satMask) : cur;
      });
    }
  }, [dongle?.serial, targetMain?.serial, targetMain?.satMask]);

  useEffect(() => {
    if (!repMainHex && targetMain) {
      setRepMainHex(targetMain.netBase);
    }
  }, [targetMain?.netBase, repMainHex]);

  // 自动从 Doorman 硬件 Flash 已保存的部位名恢复身体槽位映射（换电脑插上也能自动识别部位）
  useEffect(() => {
    if (!sharedMapLoaded || !dongle) return;
    setBodyMap((prev) => {
      let changed = false;
      const next = { ...prev };
      const usedItemKeys = new Set(Object.values(next).filter(Boolean));
      for (const sl of dongle.slots) {
        if (!sl.used) continue;
        const itemKey = `slot:${dongle.serial}:${sl.slot}`;
        if (usedItemKeys.has(itemKey)) continue;
        const matchedBody = matchSlotByNickname(sl.nickname);
        if (matchedBody && !next[matchedBody]) {
          next[matchedBody] = itemKey;
          usedItemKeys.add(itemKey);
          changed = true;
        }
      }
      if (changed) saveBodyMap(next);
      return changed ? next : prev;
    });
  }, [sharedMapLoaded, dongle]);

  // 将当前部位映射及其解析出的设备序列号同步写入共享文件，供 SteamVR Overlay 实时读取
  useEffect(() => {
    if (!sharedMapLoaded) return;
    const slots: Record<string, SharedBodyMapEntry> = {};
    for (const meta of TARKOV_BODY_SLOTS) {
      const itemKey = bodyMap[meta.id];
      if (!itemKey) continue;
      if (itemKey.startsWith('slot:')) {
        const parts = itemKey.split(':');
        const slotNum = Number(parts[parts.length - 1]);
        const dSerial = parts.slice(1, -1).join(':');
        const dFound = dongles.find((d) => d.serial === dSerial);
        const slFound = dFound?.slots.find((s) => s.slot === slotNum);
        const tel = slFound ? resolveSlotTelemetry(dSerial, slFound, liveState) : null;
        const resolvedSerial = slFound?.serial?.trim() || tel?.device?.serial || undefined;
        slots[meta.id] = {
          itemKey,
          serial: resolvedSerial,
          dongleSerial: dSerial,
          slot: Number.isFinite(slotNum) ? slotNum : undefined,
          badge: Number.isFinite(slotNum) ? `S${slotNum}` : undefined,
        };
      } else if (itemKey.startsWith('lh:')) {
        const devSer = itemKey.slice(3);
        slots[meta.id] = {
          itemKey,
          serial: devSer,
          badge: '原装',
        };
      }
    }
    const payload: SharedBodyMapPayload = { version: 1, slots };
    const serialized = JSON.stringify(payload);
    if (serialized !== lastSyncedBodyJsonRef.current) {
      lastSyncedBodyJsonRef.current = serialized;
      void saveSharedBodyMap(payload);
    }
  }, [sharedMapLoaded, bodyMap, dongles, liveState]);

  // 汇总原装接收器设备（未被任何 Doorman 槽位认领的 SteamVR Lighthouse 追踪器/手柄）
  const stockDevices = useMemo<TelemetryDevice[]>(() => {
    if (!liveState?.devices?.length) return [];
    const claimedSerials = new Set<string>();
    for (const d of dongles) {
      for (const sl of d.slots) {
        if (sl.used && sl.serial) claimedSerials.add(sl.serial);
      }
    }
    return liveState.devices.filter(
      (dv) => dv.role !== 'hmd' && dv.role !== 'base' && !claimedSerials.has(dv.serial),
    );
  }, [dongles, liveState?.devices]);

  // 反向查询：每个 itemKey 当前装备在哪个身体部位
  const itemToBodySlot = useMemo<Record<string, TarkovBodySlotId>>(() => {
    const rev: Record<string, TarkovBodySlotId> = {};
    for (const meta of TARKOV_BODY_SLOTS) {
      const k = bodyMap[meta.id];
      if (k) rev[k] = meta.id;
    }
    return rev;
  }, [bodyMap]);

  // 构建头显默认槽状态（自动读取 SteamVR 头显实时电量与刷新率/IPD）
  const hmdHudStatus = useMemo<TarkovSlotStatus>(() => {
    const hmd = liveState?.hmd;
    if (hmd && hmd.connected) {
      const hzLabel =
        hmd.refreshHz !== null && Number.isFinite(hmd.refreshHz)
          ? `${Number.isInteger(hmd.refreshHz) ? hmd.refreshHz : hmd.refreshHz.toFixed(1)} Hz`
          : '';
      const ipdLabel =
        hmd.ipdMm !== null && Number.isFinite(hmd.ipdMm) ? `IPD ${hmd.ipdMm.toFixed(1)}` : '';
      return {
        bound: true,
        online: true,
        battery: normalizeBattery(hmd.battery),
        charging: Boolean(hmd.charging),
        badgeText: 'HMD',
        subText: hmd.model || hmd.serial,
        wiredLabel: '有线',
        opticalState: hmd.valid && !hmd.standby ? 'ok' : 'standby',
        detailLeft: hmd.valid && !hmd.standby ? '定位正常' : '待机 / 丢步',
        detailRight: [hzLabel, ipdLabel].filter(Boolean).join(' · ') || '有线供电',
      };
    }
    return {
      bound: false,
      online: false,
      battery: null,
      charging: false,
      badgeText: 'HMD',
    };
  }, [liveState?.hmd]);

  // 构建全身 11 个可拖拽部位的实时电量、丢包、信号与 FPS 状态
  const slotStatuses = useMemo<Partial<Record<TarkovBodySlotId, TarkovSlotStatus>>>(() => {
    const out: Partial<Record<TarkovBodySlotId, TarkovSlotStatus>> = {};

    for (const meta of TARKOV_BODY_SLOTS) {
      const itemKey = bodyMap[meta.id];
      if (!itemKey) continue;

      if (itemKey.startsWith('slot:')) {
        const parts = itemKey.split(':');
        const slotNum = Number(parts[parts.length - 1]);
        const dSerial = parts.slice(1, -1).join(':');
        const dFound = dongles.find((d) => d.serial === dSerial);
        const slFound = dFound?.slots.find((s) => s.slot === slotNum);
        if (!slFound || !slFound.used) continue;

        const tel = resolveSlotTelemetry(dSerial, slFound, liveState);
        const isOnline = slFound.active || Boolean(tel.device?.connected);
        const opt = resolveDeviceOptical(tel.device);
        const lossPct = Number.isFinite(slFound.lossPercent)
          ? slFound.lossPercent
          : typeof tel.receiver?.loss === 'number'
            ? tel.receiver.loss
            : null;
        const rssiVal =
          slFound.rssiDongle < 0
            ? slFound.rssiDongle
            : Array.isArray(tel.receiver?.rssi) && tel.receiver.rssi[0] < 0
              ? tel.receiver.rssi[0]
              : null;
        const fpsVal =
          slFound.active && Number.isFinite(slFound.framesPerSec)
            ? slFound.framesPerSec
            : typeof tel.receiver?.framesPerSec === 'number'
              ? tel.receiver.framesPerSec
              : null;

        out[meta.id] = {
          bound: true,
          online: isOnline,
          battery: tel.battery,
          charging: tel.charging,
          badgeText: `S${slFound.slot}`,
          subText: slFound.serial || slFound.pairId,
          lossPercent: isOnline ? lossPct : null,
          rssiDbm: isOnline ? rssiVal : null,
          fps: isOnline ? fpsVal : null,
          opticalState: opt.opticalState,
          seeingBases: opt.seeingBases,
        };
      } else if (itemKey.startsWith('lh:')) {
        const devSer = itemKey.slice(3);
        const dv = liveState?.devices.find((x) => x.serial === devSer);
        if (!dv) {
          out[meta.id] = {
            bound: true,
            online: false,
            battery: null,
            charging: false,
            badgeText: '原装',
            subText: devSer,
          };
        } else {
          const rx = findReceiverForDevice(dv.serial, liveState);
          const opt = resolveDeviceOptical(dv);
          out[meta.id] = {
            bound: true,
            online: dv.connected,
            battery: normalizeBattery(dv.battery),
            charging: dv.charging,
            badgeText: '原装',
            subText: dv.serial,
            lossPercent: dv.connected && typeof rx?.loss === 'number' ? rx.loss : null,
            rssiDbm:
              dv.connected && Array.isArray(rx?.rssi) && rx.rssi[0] < 0 ? rx.rssi[0] : null,
            fps: dv.connected && typeof rx?.framesPerSec === 'number' ? rx.framesPerSec : null,
            opticalState: opt.opticalState,
            seeingBases: opt.seeingBases,
          };
        }
      }
    }
    return out;
  }, [bodyMap, dongles, liveState]);

  const assignItemToBodySlot = useCallback(
    async (payload: DragPayload, targetSlot: TarkovBodySlotId) => {
      const shortName = TARKOV_SLOT_BY_ID[targetSlot].shortName;

      setBodyMap((prev) => {
        const next: Partial<Record<TarkovBodySlotId, string>> = {};
        for (const meta of TARKOV_BODY_SLOTS) {
          const cur = prev[meta.id];
          if (cur && cur !== payload.itemKey && meta.id !== targetSlot) {
            next[meta.id] = cur;
          }
        }
        next[targetSlot] = payload.itemKey;
        saveBodyMap(next);
        return next;
      });

      if (payload.kind === 'doorman' && payload.dongleSerial && payload.slotIndex !== undefined) {
        try {
          await callBridge('dongles.set_name', {
            serial: payload.dongleSerial,
            slot: payload.slotIndex,
            name: shortName,
          });
          await refreshDongles();
          toast(`已将 S${payload.slotIndex} 装备至「${shortName}」并自动命名`);
        } catch (e) {
          toast(`部位已绑定，写入接收器名称失败: ${String(e)}`, true);
        }
      } else if (payload.kind === 'stock' && payload.deviceSerial) {
        setStockLabels((prev) => {
          const next = { ...prev, [payload.deviceSerial!]: shortName };
          saveStockLabels(next);
          return next;
        });
        toast(`已将 ${payload.deviceSerial} 装备至「${shortName}」`);
      }
    },
    [refreshDongles, toast],
  );

  const handleUnbindSlot = useCallback(
    async (slotId: TarkovBodySlotId) => {
      const removedKey = bodyMap[slotId];
      setBodyMap((prev) => {
        if (!prev[slotId]) return prev;
        const next = { ...prev };
        delete next[slotId];
        saveBodyMap(next);
        return next;
      });

      if (!removedKey) return;
      if (removedKey.startsWith('slot:')) {
        const parts = removedKey.split(':');
        const slotNum = Number(parts[parts.length - 1]);
        const dSerial = parts.slice(1, -1).join(':');
        try {
          await callBridge('dongles.set_name', {
            serial: dSerial,
            slot: slotNum,
            name: '',
          });
          await refreshDongles();
        } catch {
          // ignore
        }
      } else if (removedKey.startsWith('lh:')) {
        const devSer = removedKey.slice(3);
        setStockLabels((prev) => {
          if (!(devSer in prev)) return prev;
          const next = { ...prev };
          delete next[devSer];
          saveStockLabels(next);
          return next;
        });
      }
    },
    [bodyMap, refreshDongles],
  );

  // 全局 Pointer 拖拽跟踪（兼容桌面鼠标、触控与 VR 激光笔）
  useEffect(() => {
    const findDropSlot = (clientX: number, clientY: number): TarkovBodySlotId | null => {
      const el = document.elementFromPoint(clientX, clientY);
      const node = el?.closest?.('[data-body-slot]') as HTMLElement | SVGElement | null;
      const attr = node?.getAttribute('data-body-slot') as TarkovBodySlotId | null;
      return attr && attr in TARKOV_SLOT_BY_ID ? attr : null;
    };

    const onPointerMove = (e: PointerEvent) => {
      const pending = pendingDragRef.current;
      if (!pending) return;
      if (!pending.started) {
        if (Math.hypot(e.clientX - pending.startX, e.clientY - pending.startY) < 5) {
          return;
        }
        pending.started = true;
        setActiveDrag(pending.payload);
      }
      setDragPos({ x: e.clientX, y: e.clientY });
      setHoverBodySlot(findDropSlot(e.clientX, e.clientY));
    };

    const finishDrag = (e: PointerEvent | null, commit: boolean) => {
      const pending = pendingDragRef.current;
      if (!pending) return;
      pendingDragRef.current = null;
      const wasStarted = pending.started;
      const payload = pending.payload;
      setActiveDrag(null);
      setHoverBodySlot(null);
      if (commit && wasStarted && e) {
        const target = findDropSlot(e.clientX, e.clientY);
        if (target) {
          void assignItemToBodySlot(payload, target);
        }
      }
    };

    const onPointerUp = (e: PointerEvent) => finishDrag(e, true);
    const onPointerCancel = () => finishDrag(null, false);

    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerCancel);
    return () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerCancel);
    };
  }, [assignItemToBodySlot]);

  const startItemPointerDrag = (e: React.PointerEvent<HTMLElement>, payload: DragPayload) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest('button, input, select, a, [data-no-drag]')) return;
    pendingDragRef.current = {
      payload,
      startX: e.clientX,
      startY: e.clientY,
      started: false,
    };
    setDragPos({ x: e.clientX, y: e.clientY });
  };

  // 下方中继链路拓扑图 Canvas 渲染
  const hasActiveSlots = Boolean(dongle && dongle.slots.some((s) => s.active));
  const drawRef = useRef({ dongle, isDark, itemToBodySlot });
  drawRef.current = { dongle, isDark, itemToBodySlot };
  const requestTopoDrawRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    const cvs = topoCanvasRef.current;
    if (!cvs) return;
    let raf = 0;
    let stopped = false;

    const drawOnce = (nowMs: number) => {
      raf = 0;
      if (stopped || document.hidden || !topoCanvasRef.current) return;
      const { dongle: d, isDark: dark, itemToBodySlot: revMap } = drawRef.current;
      const hasRep = Boolean(d && (d.role === 'repeater' || d.satMask !== 0));
      const slots = d
        ? d.slots.map((s) => {
            const mappedId = revMap[`slot:${d.serial}:${s.slot}`];
            const mappedName = mappedId ? TARKOV_SLOT_BY_ID[mappedId].shortName : '';
            return {
              slot: s.slot,
              name: mappedName || s.nickname || s.model || s.serial || s.pairId || 'Empty',
              rssi: s.rssiDongle,
              relayPerSec: s.relayPerSec,
              active: s.active,
              used: s.used,
            };
          })
        : [];
      rfRenderer.drawTopology(
        topoCanvasRef.current,
        nowMs * 0.001,
        d ? d.boardName : '无 Doorman 接收器',
        hasRep,
        slots,
        dark,
      );
    };

    const requestDraw = () => {
      if (stopped || document.hidden || raf !== 0) return;
      raf = window.requestAnimationFrame(drawOnce);
    };

    requestTopoDrawRef.current = requestDraw;

    const syncBackingSize = (wCss: number, hCss: number): boolean => {
      const dpr = window.devicePixelRatio || 1;
      if (wCss <= 0 || hCss <= 0) return false;
      const tw = Math.round(wCss * dpr);
      const th = Math.round(hCss * dpr);
      if (cvs.width !== tw || cvs.height !== th) {
        cvs.width = tw;
        cvs.height = th;
        return true;
      }
      return false;
    };

    const initRect = cvs.getBoundingClientRect();
    syncBackingSize(initRect.width, initRect.height);

    const ro =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver((entries) => {
            for (const entry of entries) {
              if (syncBackingSize(entry.contentRect.width, entry.contentRect.height)) {
                requestDraw();
              }
            }
          })
        : null;
    ro?.observe(cvs);

    const onVisibilityChange = () => {
      if (document.hidden) {
        if (raf !== 0) {
          window.cancelAnimationFrame(raf);
          raf = 0;
        }
      } else {
        requestDraw();
      }
    };

    document.addEventListener('visibilitychange', onVisibilityChange);
    requestDraw();

    return () => {
      stopped = true;
      requestTopoDrawRef.current = null;
      ro?.disconnect();
      document.removeEventListener('visibilitychange', onVisibilityChange);
      if (raf !== 0) {
        window.cancelAnimationFrame(raf);
        raf = 0;
      }
    };
  }, [rfRenderer]);

  useEffect(() => {
    requestTopoDrawRef.current?.();
    if (!hasActiveSlots) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) {
        requestTopoDrawRef.current?.();
      }
    }, 80);
    return () => window.clearInterval(timer);
  }, [dongle, isDark, hasActiveSlots, itemToBodySlot]);

  const selectOptions = dongles.map((d) => ({
    value: d.serial,
    label: `${d.boardName} · ${d.serial}`,
    sublabel: `FW ${fmtFwHex(d.firmware)} · ${d.role === 'repeater' ? '中继' : '主收'}`,
  }));

  const mainCandidateOptions = mainCandidates.map((m) => ({
    value: m.serial,
    label: `${m.boardName} · ${m.serial}`,
    sublabel: `NetBase ${m.netBase}`,
  }));

  const toggleSatMask = async (bit: number) => {
    if (!dongle) return;
    try {
      const nextMask = (dongle.satMask ^ (1 << bit)) & 0x03;
      await callBridge('dongles.set_repeaters', {
        serial: dongle.serial,
        mask: nextMask,
        save: true,
      });
      await refreshDongles();
    } catch (e) {
      toast(String(e), true);
    }
  };

  const equippedCount = Object.values(slotStatuses).filter((s) => s?.bound).length;
  const batterySamples = [
    ...(hmdHudStatus.online && hmdHudStatus.battery !== null ? [hmdHudStatus.battery] : []),
    ...Object.values(slotStatuses).flatMap((s) =>
      s?.bound && s.online && s.battery !== null ? [s.battery] : [],
    ),
  ];
  const avgBattery =
    batterySamples.length > 0
      ? Math.round(batterySamples.reduce((a, b) => a + b, 0) / batterySamples.length)
      : null;

  return (
    <div className="flex h-full flex-col gap-3.5 overflow-y-auto pr-0.5">
      {/* 1. 顶部接收器与配对工具栏（无 Doorman 时自动置灰专属操作） */}
      <HCard className="flex shrink-0 flex-wrap items-center justify-between gap-2.5 p-3.5">
        <div className="flex flex-wrap items-center gap-2.5">
          <span className="text-xs font-bold text-zinc-700 dark:text-zinc-200">目标接收器</span>
          <HSelect
            value={dongle?.serial ?? ''}
            options={selectOptions}
            disabled={!dongle}
            onChange={onSelectSerial}
            placeholder="未接入 Doorman（当前为原装接收器模式）"
            className="w-80"
          />
        </div>

        <div className="flex items-center gap-2">
          <HButton
            variant={dongle?.pairing ? 'amber' : 'primary'}
            size="sm"
            disabled={!dongle && !telemetryConnected}
            title={
              !dongle && !telemetryConnected
                ? '需接入 Doorman 接收器或启动 SteamVR 定位驱动后方可配对'
                : undefined
            }
            onClick={async () => {
              if (dongle) {
                try {
                  await callBridge(dongle.pairing ? 'dongles.stop_pair' : 'dongles.pair', {
                    serial: dongle.serial,
                    seconds: 30,
                    slot: -1,
                  });
                  await refreshDongles();
                } catch (e) {
                  toast(String(e), true);
                }
              } else if (telemetryConnected) {
                try {
                  await sendTelemetryCmd({ cmd: 'pair', seconds: 30 });
                  toast('已通过 SteamVR 原装接收器开启 30s 配对');
                } catch (e) {
                  toast(String(e), true);
                }
              }
            }}
          >
            <WifiIcon className="size-3.5" />
            {dongle?.pairing ? '停止配对' : '开启 30s 配对'}
          </HButton>

          <HButton
            variant="danger"
            size="sm"
            disabled={!dongle}
            title={!dongle ? '仅 Doorman 接收器支持一键清空硬件槽位配对' : undefined}
            onClick={(e) => {
              setForgetTriggerEl(e.currentTarget);
              setConfirmForgetOpen(true);
            }}
          >
            <TrashIcon className="size-3.5" />
            清空全部配对
          </HButton>
        </div>
      </HCard>

      {/* 2. 上半主交互区：左侧塔科夫躯体电量小人 HUD + 右侧可拖拽槽位列表 */}
      <div className="grid shrink-0 grid-cols-12 gap-3.5">
        {/* 左侧：逃离塔科夫同款战术人体电量 HUD */}
        <HCard className="col-span-6 flex min-h-[430px] flex-col p-4">
          <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="text-sm font-bold text-zinc-900 dark:text-white">
                设备状态
              </span>
              <HBadge tone="zinc" className="font-mono tabular-nums">
                已装备 {equippedCount} / 11
              </HBadge>
              {avgBattery !== null && (
                <HBadge tone={batteryTone(avgBattery)} dot className="font-mono tabular-nums">
                  均值 {avgBattery}%
                </HBadge>
              )}
            </div>
          </div>

          <TarkovBodyHud
            isDark={isDark}
            hmdStatus={hmdHudStatus}
            slotStatuses={slotStatuses}
            draggingActive={Boolean(activeDrag)}
            hoverSlot={hoverBodySlot}
            showSkinToggle
            onUnbindSlot={(slotId) => void handleUnbindSlot(slotId)}
          />
        </HCard>

        {/* 右侧：接收器槽位与原装设备列表（按住拖至左侧部位自动命名，已去除手动改名框） */}
        <HCard className="col-span-6 flex max-h-[490px] min-h-[430px] flex-col p-4">
          <div className="mb-2.5 flex items-center justify-between border-b border-zinc-900/[0.08] pb-2.5 dark:border-white/10">
            <div className="flex items-center gap-2">
              <span className="text-sm font-bold text-zinc-900 dark:text-white">
                {dongle ? 'Doorman 接收器槽位' : '已连接追踪设备'}
              </span>
              <span className="text-[11px] text-zinc-500 dark:text-zinc-400">
                拖至左侧小人自动命名
              </span>
            </div>
            {dongle && (
              <HBadge tone="zinc" className="font-mono tabular-nums">
                在线 {dongle.joined} / 配对 {dongle.paired}
              </HBadge>
            )}
          </div>

          <div className="min-h-0 flex-1 space-y-2 overflow-y-auto pr-1">
            {dongle ? (
              <>
                {dongle.slots.map((sl) => {
                  const itemKey = `slot:${dongle.serial}:${sl.slot}`;
                  const boundSlotId = itemToBodySlot[itemKey];
                  const partShort = boundSlotId
                    ? TARKOV_SLOT_BY_ID[boundSlotId].shortName
                    : matchSlotByNickname(sl.nickname)
                      ? TARKOV_SLOT_BY_ID[matchSlotByNickname(sl.nickname)!].shortName
                      : sl.nickname.trim();

                  const tel = resolveSlotTelemetry(dongle.serial, sl, liveState);
                  const batPct = tel.battery;
                  const idLabel = sl.used
                    ? sl.serial || sl.pairId || sl.model || '已配对设备'
                    : '空槽位';
                  const lossVal = Math.max(
                    0,
                    Number.isFinite(sl.lossPercent) ? sl.lossPercent : 0,
                  );
                  const isBeingDragged = activeDrag?.itemKey === itemKey;

                  return (
                    <div
                      key={sl.slot}
                      onPointerDown={
                        sl.used
                          ? (e) =>
                              startItemPointerDrag(e, {
                                itemKey,
                                kind: 'doorman',
                                dongleSerial: dongle.serial,
                                slotIndex: sl.slot,
                                badge: `S${sl.slot}`,
                                label: idLabel,
                                battery: batPct,
                              })
                          : undefined
                      }
                      className={`flex flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-2.5 ring-1 ring-inset transition select-none ${
                        sl.used ? 'cursor-grab active:cursor-grabbing' : 'opacity-55'
                      } ${isBeingDragged ? 'opacity-40 ring-emerald-500/50' : ''} ${
                        sl.active
                          ? 'bg-zinc-900/[0.055] ring-zinc-900/15 hover:bg-zinc-900/[0.08] dark:bg-white/[0.065] dark:ring-white/15 dark:hover:bg-white/[0.095]'
                          : 'bg-white/55 ring-zinc-900/[0.08] dark:bg-white/[0.035] dark:ring-white/10'
                      }`}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5 text-xs font-bold text-zinc-900 dark:text-white">
                          {sl.used && (
                            <span
                              aria-hidden="true"
                              className="font-mono text-xs leading-none text-zinc-400 dark:text-zinc-500"
                              title="按住拖动到左侧小人"
                            >
                              ⋮⋮
                            </span>
                          )}
                          <span className="rounded-md bg-zinc-900/[0.07] px-1.5 py-0.5 font-mono text-[11px] text-zinc-700 dark:bg-white/[0.08] dark:text-zinc-200">
                            S{sl.slot}
                          </span>
                          <span
                            className={`truncate font-mono ${
                              sl.used
                                ? 'text-zinc-900 dark:text-zinc-100'
                                : 'font-sans font-medium text-zinc-400 dark:text-zinc-500'
                            }`}
                          >
                            {idLabel}
                          </span>

                          {sl.used && partShort && (
                            <HBadge
                              tone={sl.active ? 'emerald' : 'amber'}
                              className="px-2 py-0.5 font-bold"
                            >
                              ({partShort})
                            </HBadge>
                          )}

                          {sl.active ? (
                            <HBadge tone="emerald" dot className="px-2 py-0.5 text-[11px]">
                              在线
                            </HBadge>
                          ) : sl.used ? (
                            <HBadge tone="zinc" dot className="px-2 py-0.5 text-[11px]">
                              离线
                            </HBadge>
                          ) : null}

                          {sl.active && batPct !== null && (
                            <HBadge
                              tone={batteryTone(batPct)}
                              className="px-2 py-0.5 font-mono text-[11px] tabular-nums"
                            >
                              {batPct}%{tel.charging ? '⚡' : ''}
                            </HBadge>
                          )}
                        </div>

                        {sl.active && (
                          <div className="mt-1 flex flex-wrap items-center gap-1.5 pl-4 font-mono text-[10.5px] tabular-nums text-zinc-500 dark:text-zinc-400">
                            <span
                              className={
                                lossVal >= 5
                                  ? 'text-rose-600 dark:text-rose-400'
                                  : lossVal >= 1
                                    ? 'text-amber-600 dark:text-amber-300'
                                    : ''
                              }
                            >
                              丢包 {lossVal.toFixed(1)}%
                            </span>
                            <span>·</span>
                            <span>{sl.rssiDongle} dBm</span>
                            <span>·</span>
                            <span>{sl.framesPerSec.toFixed(0)} fps</span>
                          </div>
                        )}
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5" data-no-drag>
                        {sl.active && (
                          <>
                            <HButton
                              variant="secondary"
                              size="xs"
                              onClick={() =>
                                void callBridge('dongles.identify', {
                                  serial: dongle.serial,
                                  slot: sl.slot,
                                }).catch((e) => toast(String(e), true))
                              }
                            >
                              闪灯
                            </HButton>
                            <HButton
                              variant="secondary"
                              size="xs"
                              onClick={() =>
                                void callBridge('dongles.power_off', {
                                  serial: dongle.serial,
                                  slot: sl.slot,
                                }).catch((e) => toast(String(e), true))
                              }
                            >
                              关机
                            </HButton>
                          </>
                        )}
                        {sl.used && (
                          <HButton
                            variant="danger"
                            size="xs"
                            onClick={async () => {
                              try {
                                await callBridge('dongles.forget', {
                                  serial: dongle.serial,
                                  slot: sl.slot,
                                });
                                if (boundSlotId) {
                                  setBodyMap((prev) => {
                                    const next = { ...prev };
                                    delete next[boundSlotId];
                                    saveBodyMap(next);
                                    return next;
                                  });
                                }
                                await refreshDongles();
                              } catch (e) {
                                toast(String(e), true);
                              }
                            }}
                          >
                            解绑
                          </HButton>
                        )}
                      </div>
                    </div>
                  );
                })}

                {/* 混合场景：除 Doorman 外另有通过头显/原装棒接入的手柄或追踪器 */}
                {stockDevices.length > 0 && (
                  <div className="pt-2">
                    <div className="mb-1.5 px-1 text-[11px] font-semibold text-zinc-500 dark:text-zinc-400">
                      其他原装接收器设备（同样可拖入左侧装备）
                    </div>
                    <div className="space-y-2">
                      {stockDevices.map((dv) => {
                        const itemKey = `lh:${dv.serial}`;
                        const boundSlotId = itemToBodySlot[itemKey];
                        const partShort = boundSlotId
                          ? TARKOV_SLOT_BY_ID[boundSlotId].shortName
                          : (stockLabels[dv.serial] ?? '');
                        const batPct = normalizeBattery(dv.battery);
                        return (
                          <div
                            key={dv.serial}
                            onPointerDown={(e) =>
                              startItemPointerDrag(e, {
                                itemKey,
                                kind: 'stock',
                                deviceSerial: dv.serial,
                                badge: '原装',
                                label: dv.serial,
                                battery: batPct,
                              })
                            }
                            className="flex cursor-grab flex-wrap items-center justify-between gap-2 rounded-xl bg-white/55 px-3 py-2.5 ring-1 ring-inset ring-zinc-900/[0.08] select-none active:cursor-grabbing dark:bg-white/[0.04] dark:ring-white/10"
                          >
                            <div className="flex flex-wrap items-center gap-1.5 text-xs font-bold text-zinc-900 dark:text-white">
                              <span className="font-mono text-zinc-400">⋮⋮</span>
                              <HBadge tone="zinc" className="px-1.5 py-0.5 text-[10.5px]">
                                原装
                              </HBadge>
                              <span className="font-mono">{dv.serial}</span>
                              {partShort && (
                                <HBadge tone="emerald" className="px-2 py-0.5 font-bold">
                                  ({partShort})
                                </HBadge>
                              )}
                              {batPct !== null && (
                                <HBadge
                                  tone={batteryTone(batPct)}
                                  className="px-2 py-0.5 font-mono text-[11px] tabular-nums"
                                >
                                  {batPct}%{dv.charging ? '⚡' : ''}
                                </HBadge>
                              )}
                            </div>

                            <div className="flex items-center gap-1.5" data-no-drag>
                              <HButton
                                variant="secondary"
                                size="xs"
                                onClick={() =>
                                  void sendTelemetryCmd({ cmd: 'identify', serial: dv.serial }).catch(
                                    (e) => toast(String(e), true),
                                  )
                                }
                              >
                                <BoltIcon className="size-3" />
                                闪灯
                              </HButton>
                              <HButton
                                variant="danger"
                                size="xs"
                                onClick={() =>
                                  void sendTelemetryCmd({ cmd: 'powerOff', serial: dv.serial }).catch(
                                    (e) => toast(String(e), true),
                                  )
                                }
                              >
                                <PowerIcon className="size-3" />
                                关机
                              </HButton>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </>
            ) : stockDevices.length > 0 ? (
              /* 纯原装接收器模式（未刷 Doorman）：原装追踪器照样可拖到塔科夫小人上显示电量与部位，Doorman 专属单槽解绑置灰 */
              stockDevices.map((dv) => {
                const itemKey = `lh:${dv.serial}`;
                const boundSlotId = itemToBodySlot[itemKey];
                const partShort = boundSlotId
                  ? TARKOV_SLOT_BY_ID[boundSlotId].shortName
                  : (stockLabels[dv.serial] ?? '');
                const batPct = normalizeBattery(dv.battery);
                const isBeingDragged = activeDrag?.itemKey === itemKey;

                return (
                  <div
                    key={dv.serial}
                    onPointerDown={(e) =>
                      startItemPointerDrag(e, {
                        itemKey,
                        kind: 'stock',
                        deviceSerial: dv.serial,
                        badge: '原装',
                        label: dv.serial,
                        battery: batPct,
                      })
                    }
                    className={`flex cursor-grab flex-wrap items-center justify-between gap-2 rounded-xl bg-white/60 px-3 py-2.5 ring-1 ring-inset ring-zinc-900/[0.09] transition select-none active:cursor-grabbing dark:bg-white/[0.05] dark:ring-white/12 ${
                      isBeingDragged ? 'opacity-40 ring-emerald-500/50' : ''
                    }`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5 text-xs font-bold text-zinc-900 dark:text-white">
                        <span className="font-mono text-zinc-400 dark:text-zinc-500">⋮⋮</span>
                        <span className="rounded-md bg-zinc-900/[0.07] px-1.5 py-0.5 font-mono text-[10.5px] text-zinc-600 dark:bg-white/[0.08] dark:text-zinc-300">
                          原装无线
                        </span>
                        <span className="truncate font-mono">{dv.serial}</span>
                        {partShort && (
                          <HBadge tone="emerald" className="px-2 py-0.5 font-bold">
                            ({partShort})
                          </HBadge>
                        )}
                        <HBadge
                          tone={dv.connected ? 'emerald' : 'zinc'}
                          dot
                          className="px-2 py-0.5 text-[11px]"
                        >
                          {dv.connected ? '在线' : '离线'}
                        </HBadge>
                        {batPct !== null && (
                          <HBadge
                            tone={batteryTone(batPct)}
                            className="px-2 py-0.5 font-mono text-[11px] tabular-nums"
                          >
                            {batPct}%{dv.charging ? '⚡' : ''}
                          </HBadge>
                        )}
                      </div>
                      <div className="mt-1 pl-4 text-[11px] text-zinc-500 dark:text-zinc-400">
                        {dv.model || 'Lighthouse 设备'} · 观测基站 {dv.basesSeen} 台
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-1.5" data-no-drag>
                      <HButton
                        variant="secondary"
                        size="xs"
                        disabled={!dv.connected}
                        onClick={() =>
                          void sendTelemetryCmd({ cmd: 'identify', serial: dv.serial }).catch((e) =>
                            toast(String(e), true),
                          )
                        }
                      >
                        闪灯
                      </HButton>
                      <HButton
                        variant="secondary"
                        size="xs"
                        disabled={!dv.connected}
                        onClick={() =>
                          void sendTelemetryCmd({ cmd: 'powerOff', serial: dv.serial }).catch((e) =>
                            toast(String(e), true),
                          )
                        }
                      >
                        关机
                      </HButton>
                      <HButton
                        variant="danger"
                        size="xs"
                        disabled
                        title="原装 Watchman 接收器不支持单槽硬件解绑（仅 Doorman 支持）"
                      >
                        解绑
                      </HButton>
                    </div>
                  </div>
                );
              })
            ) : (
              <div className="glass-well flex h-full min-h-[260px] items-center justify-center rounded-2xl px-6 text-center">
                <HBadge tone="zinc">暂无可用追踪设备</HBadge>
              </div>
            )}
          </div>
        </HCard>
      </div>

      {/* 3. 下移并排区：中继链路拓扑图 + 无线中继器角色设置（无 Doorman 时整体置灰禁用） */}
      <div className="grid shrink-0 grid-cols-12 gap-3.5">
        {/* 左下：中继链路拓扑图 */}
        <HCard
          className={`col-span-6 flex h-[228px] flex-col p-4 transition-opacity ${
            !dongle ? 'opacity-55' : ''
          }`}
        >
          <div className="mb-2.5 flex items-center justify-between">
            <span className="text-sm font-bold text-zinc-900 dark:text-white">中继与无线链路拓扑</span>
            {dongle ? (
              <HBadge tone="zinc" className="font-mono tabular-nums">
                已连接 {dongle.joined} / 已配对 {dongle.paired}
              </HBadge>
            ) : (
              <HBadge tone="zinc">仅限 Doorman</HBadge>
            )}
          </div>
          <div className="glass-well relative min-h-0 flex-1 overflow-hidden rounded-2xl">
            <canvas
              ref={topoCanvasRef}
              className={`h-full w-full ${!dongle ? 'invisible' : ''}`}
            />
          </div>
        </HCard>

        {/* 右下：无线中继器角色设置 */}
        <HCard
          className={`col-span-6 flex min-h-[228px] flex-col justify-between p-4 transition-opacity ${
            !dongle ? 'opacity-55' : ''
          }`}
        >
          <div className="flex items-center justify-between border-b border-zinc-900/[0.08] pb-2.5 dark:border-white/10">
            <span className="text-sm font-bold text-zinc-900 dark:text-white">
              无线中继器角色
            </span>
            {dongle ? (
              <HBadge tone="zinc" className="font-mono">
                {dongle.role === 'repeater'
                  ? `中继 Sat#${dongle.satId}`
                  : `主收 · ${dongle.netBase}`}
              </HBadge>
            ) : (
              <HBadge tone="zinc">仅限 Doorman</HBadge>
            )}
          </div>

          <div className="mt-3 flex-1">
            {!dongle ? (
              <div className="space-y-3 pointer-events-none select-none">
                <div className="grid grid-cols-2 gap-2.5 opacity-60">
                  {[0, 1].map((id) => (
                    <div
                      key={id}
                      className="glass-well flex items-center justify-between gap-2 rounded-2xl p-3"
                    >
                      <div>
                        <div className="text-xs font-semibold text-zinc-700 dark:text-zinc-300">
                          中继槽 #{id}
                        </div>
                        <div className="mt-0.5 font-mono text-[11px] text-zinc-400">未接入</div>
                      </div>
                      <HSwitch checked={false} disabled onChange={() => {}} />
                    </div>
                  ))}
                </div>
                <div className="glass-well flex items-center justify-end gap-2 rounded-2xl px-3 py-2.5 text-[11px] text-zinc-500 dark:text-zinc-400">
                  <HButton variant="secondary" size="xs" disabled>
                    手动输入主收地址
                  </HButton>
                </div>
              </div>
            ) : dongle.role === 'repeater' ? (
              <div className="glass-well flex items-center justify-between gap-2 rounded-2xl p-3.5">
                <div className="min-w-0 text-xs text-zinc-700 dark:text-zinc-200">
                  目标主收{' '}
                  <span className="font-mono font-bold text-zinc-600 dark:text-zinc-300">
                    {dongle.mainBase}
                  </span>{' '}
                  · {dongle.satSynced ? `已同步 (${dongle.satMainRssi}dBm)` : '未同步'}
                </div>
                <HButton
                  variant="soft"
                  size="sm"
                  disabled={linkingRepeater}
                  onClick={async () => {
                    setLinkingRepeater(true);
                    try {
                      await callBridge('dongles.set_role', {
                        serial: dongle.serial,
                        role: 0,
                        satId: 0,
                        mainBase: '0',
                      });
                      const matchedMain = dongles.find(
                        (m) =>
                          m.serial !== dongle.serial &&
                          m.role === 'main' &&
                          Boolean(m.netBase) &&
                          Boolean(dongle.mainBase) &&
                          m.netBase.toLowerCase() === dongle.mainBase.toLowerCase(),
                      );
                      if (matchedMain && dongle.satId >= 0 && dongle.satId <= 1) {
                        const nextMask = (matchedMain.satMask & ~(1 << dongle.satId)) & 0x03;
                        if (nextMask !== matchedMain.satMask) {
                          await callBridge('dongles.set_repeaters', {
                            serial: matchedMain.serial,
                            mask: nextMask,
                            save: true,
                          });
                        }
                      }
                      toast('已切回主接收器角色');
                      await refreshDongles();
                    } catch (e) {
                      toast(String(e), true);
                    } finally {
                      setLinkingRepeater(false);
                    }
                  }}
                >
                  切回主接收器
                </HButton>
              </div>
            ) : (
              <div className="space-y-3">
                <div className="grid grid-cols-2 gap-2.5">
                  {[0, 1].map((id) => {
                    const enabled = ((dongle.satMask >> id) & 1) !== 0;
                    const rs = dongle.relaySats.find((r) => r.id === id) ?? dongle.relaySats[id];
                    const rssiVal =
                      rs && rs.hearsMainRssi < 0
                        ? rs.hearsMainRssi
                        : rs && rs.heardRssi < 0
                          ? rs.heardRssi
                          : 0;
                    return (
                      <div
                        key={id}
                        className="glass-well flex items-center justify-between gap-2 rounded-2xl p-3"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="text-xs font-semibold text-zinc-800 dark:text-zinc-100">
                            中继槽 #{id}
                          </div>
                          <div className="mt-0.5 font-mono text-[11px] tabular-nums text-zinc-500 dark:text-zinc-400">
                            {rs ? `${rs.acceptedPerSec.toFixed(0)} pkt/s` : '0 pkt/s'}
                            {rssiVal < 0 ? ` · ${rssiVal} dBm` : ''}
                          </div>
                          {rs?.autoSerial && (
                            <div
                              className="mt-0.5 truncate font-mono text-[10px] text-zinc-500 dark:text-zinc-400"
                              title={rs.autoSerial}
                            >
                              已发现 {rs.autoSerial}
                            </div>
                          )}
                        </div>
                        <HSwitch checked={enabled} onChange={() => void toggleSatMask(id)} />
                      </div>
                    );
                  })}
                </div>

                {!manualMainMode && mainCandidates.length > 0 && targetMain ? (
                  <div className="space-y-2">
                    <div className="flex items-center gap-2">
                      <HSelect
                        value={targetMain.serial}
                        options={mainCandidateOptions}
                        onChange={(ser) => {
                          setSelectedMainSerial(ser);
                          const nextMain = mainCandidates.find((m) => m.serial === ser);
                          if (nextMain) {
                            setRepSatId(pickFreeSatSlot(nextMain.satMask));
                          }
                        }}
                        className="min-w-0 flex-1"
                      />
                      <HSelect
                        value={repSatId}
                        options={[
                          { value: 0, label: 'Sat #0' },
                          { value: 1, label: 'Sat #1' },
                        ]}
                        onChange={setRepSatId}
                        className="w-24 shrink-0"
                      />
                      <HButton
                        variant="primary"
                        size="sm"
                        disabled={linkingRepeater}
                        onClick={async () => {
                          setLinkingRepeater(true);
                          try {
                            await callBridge('dongles.set_role', {
                              serial: dongle.serial,
                              role: 1,
                              satId: repSatId,
                              mainBase: targetMain.netBase,
                            });
                            await callBridge('dongles.set_repeaters', {
                              serial: targetMain.serial,
                              mask: (targetMain.satMask | (1 << repSatId)) & 0x03,
                              save: true,
                            });
                            toast(`已自动绑定至主接收器 ${targetMain.serial} (Sat #${repSatId})`);
                            await refreshDongles();
                          } catch (e) {
                            toast(String(e), true);
                          } finally {
                            setLinkingRepeater(false);
                          }
                        }}
                      >
                        一键设为中继
                      </HButton>
                    </div>
                    <div className="flex items-center justify-between text-[11px] text-zinc-500 dark:text-zinc-400">
                      <span>已自动发现 {mainCandidates.length} 台本机主接收器</span>
                      <button
                        type="button"
                        onClick={() => {
                          setRepMainHex(targetMain.netBase);
                          setManualMainMode(true);
                        }}
                        className="cursor-pointer font-medium text-zinc-600 underline-offset-2 transition-colors hover:text-zinc-900 hover:underline dark:text-zinc-400 dark:hover:text-zinc-100"
                      >
                        手动填地址
                      </button>
                    </div>
                  </div>
                ) : !manualMainMode ? (
                  <div className="glass-well flex items-center justify-between gap-2 rounded-2xl px-3 py-2.5 text-[11px] text-zinc-500 dark:text-zinc-400">
                    <span>未检测到本机其他主接收器 · 插上两根棒可自动发现绑定</span>
                    <button
                      type="button"
                      onClick={() => setManualMainMode(true)}
                      className="shrink-0 cursor-pointer font-medium text-zinc-700 underline-offset-2 transition-colors hover:text-zinc-950 hover:underline dark:text-zinc-300 dark:hover:text-white"
                    >
                      手动输入主收地址
                    </button>
                  </div>
                ) : (
                  <div className="space-y-2">
                    <div className="flex items-center gap-2">
                      <HInput
                        mono
                        value={repMainHex}
                        onChange={setRepMainHex}
                        placeholder="主收 NetBase (8位HEX)"
                        className="min-w-0 flex-1"
                      />
                      <HSelect
                        value={repSatId}
                        options={[
                          { value: 0, label: 'Sat #0' },
                          { value: 1, label: 'Sat #1' },
                        ]}
                        onChange={setRepSatId}
                        className="w-24 shrink-0"
                      />
                      <HButton
                        variant="secondary"
                        size="sm"
                        disabled={linkingRepeater}
                        onClick={async () => {
                          const hex = repMainHex.trim();
                          if (!/^[0-9a-fA-F]{6,8}$/.test(hex) || /^0+$/.test(hex)) {
                            toast('请输入有效的主接收器 NetBase 地址', true);
                            return;
                          }
                          setLinkingRepeater(true);
                          try {
                            await callBridge('dongles.set_role', {
                              serial: dongle.serial,
                              role: 1,
                              satId: repSatId,
                              mainBase: hex,
                            });
                            toast('已切换为无线中继器');
                            await refreshDongles();
                          } catch (e) {
                            toast(String(e), true);
                          } finally {
                            setLinkingRepeater(false);
                          }
                        }}
                      >
                        设为中继
                      </HButton>
                    </div>
                    <div className="flex justify-end">
                      <button
                        type="button"
                        onClick={() => setManualMainMode(false)}
                        className="cursor-pointer text-[11px] font-medium text-zinc-600 underline-offset-2 transition-colors hover:text-zinc-900 hover:underline dark:text-zinc-400 dark:hover:text-zinc-100"
                      >
                        {mainCandidates.length > 0 ? '返回自动发现' : '收起手动输入'}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </HCard>
      </div>

      {/* 战术拖拽跟随浮层芯片 */}
      {activeDrag && (
        <div
          aria-hidden="true"
          style={{
            transform: `translate3d(${dragPos.x + 14}px, ${dragPos.y - 18}px, 0)`,
          }}
          className="pointer-events-none fixed top-0 left-0 z-50 flex items-center gap-2 rounded-xl bg-zinc-900/95 px-3 py-1.5 font-mono text-xs font-bold text-emerald-300 ring-1 ring-emerald-400/60 shadow-2xl dark:bg-zinc-950/95"
        >
          <span className="rounded bg-emerald-500/20 px-1.5 py-0.5 text-[10.5px] text-emerald-300">
            {activeDrag.badge}
          </span>
          <span className="text-white">{activeDrag.label}</span>
          {hoverBodySlot && (
            <span className="text-emerald-400">
              → ({TARKOV_SLOT_BY_ID[hoverBodySlot].shortName})
            </span>
          )}
        </div>
      )}

      <HConfirmDialog
        open={confirmForgetOpen}
        triggerEl={forgetTriggerEl}
        title="清空全部配对记录"
        description={`确定要清空接收器 ${dongle?.serial ?? ''} 上的所有已绑定槽位吗？清空后需要重新为手柄和追踪器配对。`}
        confirmLabel="确认清空"
        danger
        onClose={() => setConfirmForgetOpen(false)}
        onConfirm={async () => {
          if (!dongle) return;
          try {
            await callBridge('dongles.forget', { serial: dongle.serial, slot: -1 });
            setBodyMap({});
            saveBodyMap({});
            toast('已清空全部配对记录');
            await refreshDongles();
          } catch (e) {
            toast(String(e), true);
          }
        }}
      />
    </div>
  );
}
