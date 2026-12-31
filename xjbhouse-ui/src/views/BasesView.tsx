import { tr } from '../i18n';
import { ControlHelp } from '../components/ControlHelp';
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowPathIcon,
  BoltIcon,
  CheckIcon,
  ExclamationTriangleIcon,
  MoonIcon,
  PencilSquareIcon,
  PowerIcon,
  SparklesIcon,
  ViewfinderCircleIcon,
  XMarkIcon,
} from '@heroicons/react/20/solid';
import { callBridge, sendTelemetryCmd } from '../backend';
import { HBadge, HButton, HCard, HCollapse, HSegmented, HSelect, HSwitch } from '../components/ui';
import { useBaseNames } from '../lib/baseNames';
import {
  EASE_MORPH,
  EASE_SHIFT,
  MOTION_DURATIONS,
  REDUCED_FADE_MS,
  getMotionDuration,
  prefersReducedMotion,
} from '../lib/motion';
import type {
  BaseStationBleStation,
  BaseStationBleStatus,
  TelemetryBase,
  TelemetryState,
} from '../types';

const CH_OPTIONS = Array.from({ length: 16 }, (_, i) => ({
  value: i + 1,
  label: `信道 ${i + 1}`,
}));

const BASE_NAME_PRESETS = ['左前', '右前', '左后', '右后', '床头', '书桌'] as const;

interface BaseCardGeom {
  x: number;
  y: number;
  width: number;
  height: number;
  className: string;
  html: string;
}

interface BaseGridSnapshot {
  items: Map<string, BaseCardGeom>;
  viewportWidth: number;
  viewportHeight: number;
}

function captureBaseGridSnapshot(
  grid: HTMLElement,
  viewportEl: HTMLElement,
): BaseGridSnapshot {
  const gRect = grid.getBoundingClientRect();
  const vRect = viewportEl.getBoundingClientRect();
  const items = new Map<string, BaseCardGeom>();
  grid.querySelectorAll<HTMLElement>('[data-base-id]').forEach((el) => {
    const id = el.getAttribute('data-base-id');
    if (!id) return;
    const r = el.getBoundingClientRect();
    items.set(id, {
      x: r.left - gRect.left - grid.clientLeft + grid.scrollLeft,
      y: r.top - gRect.top - grid.clientTop + grid.scrollTop,
      width: r.width,
      height: r.height,
      className: el.className,
      html: el.innerHTML,
    });
  });
  return {
    items,
    viewportWidth: vRect.width,
    viewportHeight: vRect.height,
  };
}

export function BasesView({
  visibleBases,
  liveState,
  toast,
}: {
  visibleBases: ReadonlySet<string> | null;
  liveState: TelemetryState | null;
  toast: (msg: string, err?: boolean) => void;
}) {
  const [targetChMap, setTargetChMap] = useState<Record<string, number>>({});
  const [busySerial, setBusySerial] = useState<string | null>(null);
  const [resolving, setResolving] = useState(false);
  const [bleCmdBusy, setBleCmdBusy] = useState(false);
  const [baseNames, setBaseName] = useBaseNames();
  const [editingSerial, setEditingSerial] = useState<string | null>(null);
  const [editingDraft, setEditingDraft] = useState('');

  const startEditName = (serial: string) => {
    setEditingSerial(serial);
    setEditingDraft(baseNames[serial] ?? '');
  };

  const commitEditName = (serial: string, rawValue: string) => {
    const trimmed = rawValue.trim();
    setBaseName(serial, trimmed);
    setEditingSerial(null);
    setEditingDraft('');
    if (trimmed) {
      toast(`已备注基站 ${serial} 为「${trimmed}」`);
    } else if (baseNames[serial]) {
      toast(`已清除基站 ${serial} 的备注`);
    }
  };

  const cancelEditName = () => {
    setEditingSerial(null);
    setEditingDraft('');
  };

  const viewRootRef = useRef<HTMLDivElement | null>(null);
  const gridRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(false);
  const prevSigRef = useRef<string>('');
  const prevSnapRef = useRef<BaseGridSnapshot | null>(null);
  const resizeSuppressUntilRef = useRef(0);
  const lastObservedWidthRef = useRef<number | null>(null);
  const activeClonesRef = useRef<Set<HTMLElement>>(new Set());
  const activeAnimsRef = useRef<Set<Animation>>(new Set());

  const bases = liveState?.bases ?? [];
  const bleStatus: BaseStationBleStatus | undefined = liveState?.settings?.baseStations;
  const [optBle, setOptBle] = useState<{
    manage?: boolean;
    autoPower?: boolean;
    sleep?: 'standby' | 'off';
    until: number;
  } | null>(null);

  useEffect(() => {
    if (!optBle) return;
    const matched =
      (optBle.manage === undefined || bleStatus?.manage === optBle.manage) &&
      (optBle.autoPower === undefined || bleStatus?.autoPower === optBle.autoPower) &&
      (optBle.sleep === undefined || bleStatus?.sleep === optBle.sleep);
    if (matched) {
      setOptBle(null);
      return;
    }
    const delay = Math.max(50, optBle.until - Date.now());
    const timer = window.setTimeout(() => setOptBle(null), delay);
    return () => window.clearTimeout(timer);
  }, [optBle, bleStatus?.manage, bleStatus?.autoPower, bleStatus?.sleep]);

  const effectiveBleManage =
    optBle && optBle.until > Date.now() && optBle.manage !== undefined
      ? optBle.manage
      : Boolean(bleStatus?.manage);
  const effectiveBleAutoPower =
    optBle && optBle.until > Date.now() && optBle.autoPower !== undefined
      ? optBle.autoPower
      : Boolean(bleStatus?.autoPower);
  const effectiveBleSleep: 'standby' | 'off' =
    optBle && optBle.until > Date.now() && optBle.sleep !== undefined
      ? optBle.sleep
      : bleStatus?.sleep === 'off'
        ? 'off'
        : 'standby';

  const bleStations = bleStatus?.stations ?? [];
  const bleServiceRunning = Boolean(bleStatus?.running);
  const bleAdapterReady = Boolean(bleServiceRunning && bleStatus?.library !== false && bleStatus?.adapter);
  const bleManageOn = Boolean(bleAdapterReady && effectiveBleManage);

  interface UnifiedBaseItem {
    key: string;
    serial: string;
    bleTarget: string;
    lh2: boolean;
    optical: TelemetryBase | null;
    ble: BaseStationBleStation | null;
  }

  const unifiedBases = useMemo<UnifiedBaseItem[]>(() => {
    const out: UnifiedBaseItem[] = [];
    const matchedBleIds = new Set<string>();

    for (const b of bases) {
      if (!b) continue;
      const bSerialUp = (b.serial ?? '').toUpperCase();
      const linked =
        bleStations.find(
          (st) =>
            st &&
            bSerialUp &&
            ((st.serial && st.serial.toUpperCase() === bSerialUp) ||
              (st.name && st.name.toUpperCase() === bSerialUp)),
        ) ?? null;
      if (linked) matchedBleIds.add(linked.id);
      out.push({
        key: b.serial,
        serial: b.serial,
        bleTarget: linked?.serial || linked?.id || b.serial,
        lh2: b.lh2,
        optical: b,
        ble: linked,
      });
    }

    for (const st of bleStations) {
      if (matchedBleIds.has(st.id)) continue;
      const key = st.serial || st.id;
      out.push({
        key,
        serial: st.serial || st.name || st.id,
        bleTarget: st.serial || st.id,
        lh2: st.version === 2,
        optical: null,
        ble: st,
      });
    }

    return out;
  }, [bases, bleStations]);

  const roomPowerTargets = unifiedBases.filter((item) => Boolean(item.ble?.serial));
  const basesSig = unifiedBases.map((item) => item.key).join('|');

  const updateBaseBleSettings = async (patch: {
    manage?: boolean;
    autoPower?: boolean;
    sleep?: 'standby' | 'off';
  }) => {
    if (!liveState) return;
    setBleCmdBusy(true);
    setOptBle((prev) => ({ ...(prev ?? { until: 0 }), ...patch, until: Date.now() + 1800 }));
    try {
      await sendTelemetryCmd({ cmd: 'baseStations', ...patch }, true);
    } catch (e) {
      setOptBle(null);
      toast(String(e), true);
    } finally {
      setBleCmdBusy(false);
    }
  };

  const sendPowerTo = async (
    targetSerial: string,
    label: string,
    state: 'on' | 'standby' | 'off',
  ) => {
    setBusySerial(targetSerial);
    try {
      await sendTelemetryCmd({ cmd: 'basePower', serial: targetSerial, state }, true);
      const verb = state === 'on' ? '唤醒' : state === 'standby' ? '待机' : '关机';
      toast(`已向基站 ${label} 发送${verb}指令`);
    } catch (e) {
      toast(String(e), true);
    } finally {
      setBusySerial(null);
    }
  };

  const sendPowerAll = async (state: 'on' | 'standby' | 'off') => {
    const targets = roomPowerTargets
      .map((item) => ({
        serial: item.bleTarget,
        state: !item.lh2 && state === 'standby' ? 'off' : state,
      }));
    if (targets.length === 0) {
      toast('当前尚未发现可控制的蓝牙基站', true);
      return;
    }
    setBleCmdBusy(true);
    try {
      for (const t of targets) {
        await sendTelemetryCmd({ cmd: 'basePower', serial: t.serial, state: t.state, roomOnly: true }, true);
      }
      const verb = state === 'on' ? '唤醒' : state === 'standby' ? '待机' : '关机';
      toast(`已向 ${targets.length} 台基站发送${verb}指令`);
    } catch (e) {
      toast(String(e), true);
    } finally {
      setBleCmdBusy(false);
    }
  };

  const resolveConflicts = async () => {
    if (!liveState || bases.length === 0) return;
    setResolving(true);
    try {
      if (bleServiceRunning) {
        if (!bleManageOn) {
          toast('要更改信道，请先开启「蓝牙电源与信道管理」', true);
          return;
        }
        const planRes = await callBridge<{ moved?: Array<{ serial: string; from: number; to: number }> }>(
          'ble.plan_channels', { time: liveState.t, bases });
        const moves = Array.isArray(planRes?.moved) ? planRes.moved : [];
        if (moves.length === 0) {
          toast('当前所有 2.0 基站信道均无冲突');
          return;
        }
        for (const mv of moves) {
          await sendTelemetryCmd({ cmd: 'baseChannel', serial: mv.serial, channel: mv.to }, true);
        }
        toast(`已向蓝牙服务提交 ${moves.length} 台基站的信道调整`);
      } else {
        const res = await callBridge<{
          moved: Array<{ serial: string; from: number; to: number }>;
          message?: string;
        }>('ble.auto_resolve_channels', { time: liveState.t, bases });
        if (res.moved && res.moved.length > 0) {
          toast(`已自动调整 ${res.moved.length} 台基站信道`);
        } else {
          toast(res.message || '当前基站信道无冲突');
        }
      }
    } catch (e) {
      toast(String(e), true);
    } finally {
      setResolving(false);
    }
  };

  const cleanupMotion = () => {
    activeAnimsRef.current.forEach((anim) => anim.cancel());
    activeAnimsRef.current.clear();
    activeClonesRef.current.forEach((clone) => clone.remove());
    activeClonesRef.current.clear();
  };

  // Unmount cleanup
  useEffect(() => {
    return () => {
      cleanupMotion();
    };
  }, []);

  // ResizeObserver + window.resize static exemption guard (zero resize animation)
  useEffect(() => {
    const viewportEl = viewRootRef.current;
    if (!viewportEl) return;

    const onResize = () => {
      resizeSuppressUntilRef.current = performance.now() + 200;
      cleanupMotion();
      const grid = gridRef.current;
      if (grid && viewRootRef.current) {
        prevSnapRef.current = captureBaseGridSnapshot(grid, viewRootRef.current);
      }
    };

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => {
        const w = viewportEl.getBoundingClientRect().width;
        const prevW = lastObservedWidthRef.current;
        if (prevW === null) {
          lastObservedWidthRef.current = w;
          return;
        }
        if (Math.abs(w - prevW) > 0.5) {
          lastObservedWidthRef.current = w;
          onResize();
        }
      });
      ro.observe(viewportEl);
    }

    window.addEventListener('resize', onResize, { passive: true });
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', onResize);
    };
  }, []);

  // Section 2.h non-diagonal 2-column grid FLIP reflow (triggered ONLY on ordered serial list change)
  useLayoutEffect(() => {
    const grid = gridRef.current;
    const viewportEl = viewRootRef.current;

    if (!grid || !viewportEl) {
      cleanupMotion();
      prevSnapRef.current = null;
      prevSigRef.current = basesSig;
      mountedRef.current = true;
      return;
    }

    if (!mountedRef.current) {
      mountedRef.current = true;
      prevSigRef.current = basesSig;
      prevSnapRef.current = captureBaseGridSnapshot(grid, viewportEl);
      return;
    }

    if (prevSigRef.current === basesSig) return;
    prevSigRef.current = basesSig;

    // Capture live visual transform offsets for seamless mid-flight interruption before canceling
    const liveOffsets = new Map<string, { x: number; y: number }>();
    if (activeAnimsRef.current.size > 0) {
      grid.querySelectorAll<HTMLElement>('[data-base-id]').forEach((el) => {
        const id = el.getAttribute('data-base-id');
        if (!id) return;
        const tf = window.getComputedStyle(el).transform;
        if (tf && tf !== 'none') {
          try {
            const m = new DOMMatrixReadOnly(tf);
            if (Math.abs(m.m41) > 0.25 || Math.abs(m.m42) > 0.25) {
              liveOffsets.set(id, { x: m.m41, y: m.m42 });
            }
          } catch {
            // ignore non-parseable transform
          }
        }
      });
    }

    cleanupMotion();

    const prev = prevSnapRef.current;
    const nextSnap = captureBaseGridSnapshot(grid, viewportEl);
    prevSnapRef.current = nextSnap;

    // Static resize exemption
    if (
      performance.now() < resizeSuppressUntilRef.current ||
      (prev && Math.abs(nextSnap.viewportWidth - prev.viewportWidth) > 1)
    ) {
      return;
    }

    const ms = getMotionDuration(MOTION_DURATIONS.reflow.desktop, MOTION_DURATIONS.reflow.keyboard);
    const reduced = prefersReducedMotion();

    const trackAnim = (anim: Animation) => {
      activeAnimsRef.current.add(anim);
      const release = () => activeAnimsRef.current.delete(anim);
      anim.addEventListener('finish', release, { once: true });
      anim.addEventListener('cancel', release, { once: true });
    };

    grid.querySelectorAll<HTMLElement>('[data-base-id]').forEach((el) => {
      const id = el.getAttribute('data-base-id');
      if (!id) return;
      const nextItem = nextSnap.items.get(id);
      if (!nextItem) return;

      const prevItem = prev?.items.get(id);
      if (!prevItem) {
        // Newly discovered base station enters gently
        const enterAnim = el.animate(
          reduced
            ? [{ opacity: 0 }, { opacity: 1 }]
            : [
                { opacity: 0, transform: 'translate3d(0, 10px, 0) scale(0.98)' },
                { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' },
              ],
          {
            duration: reduced ? REDUCED_FADE_MS : ms,
            easing: reduced ? 'ease-out' : EASE_MORPH,
          },
        );
        trackAnim(enterAnim);
        return;
      }

      const live = liveOffsets.get(id);
      const oldX = prevItem.x + (live?.x ?? 0);
      const oldY = prevItem.y + (live?.y ?? 0);
      const dx = oldX - nextItem.x;
      const dy = oldY - nextItem.y;

      if (Math.abs(dx) < 0.75 && Math.abs(dy) < 0.75) return;

      if (reduced) {
        const fadeAnim = el.animate([{ opacity: 0.35 }, { opacity: 1 }], {
          duration: REDUCED_FADE_MS,
          easing: 'ease-out',
        });
        trackAnim(fadeAnim);
        return;
      }

      const isCrossRow = Math.abs(dx) > 20 && Math.abs(dy) > 20;

      if (!isCrossRow) {
        // Same-row or single-column vertical shift: direct pure-transform FLIP
        const moveAnim = el.animate(
          [
            { transform: `translate3d(${dx}px, ${dy}px, 0)` },
            { transform: 'translate3d(0, 0, 0)' },
          ],
          { duration: ms, easing: EASE_SHIFT },
        );
        trackAnim(moveAnim);
        return;
      }

      // Cross-row shift: strictly ban diagonal crossing across the 2-column grid.
      // Clone exits horizontally off its old row while the real card enters from the opposite edge of its new row.
      const exitDir = dx > 0 ? 1 : -1;
      const enterFromDir = -exitDir;

      const clone = document.createElement('div');
      clone.className = `${prevItem.className} pointer-events-none select-none`;
      clone.setAttribute('aria-hidden', 'true');
      clone.dataset.flipClone = 'true';
      clone.innerHTML = el.innerHTML || prevItem.html;
      clone.querySelectorAll<HTMLElement>('button, input, select, textarea, a, [tabindex]').forEach((node) => {
        node.setAttribute('tabindex', '-1');
      });
      clone.querySelectorAll('[id]').forEach((node) => {
        node.removeAttribute('id');
      });
      clone.style.position = 'absolute';
      clone.style.left = `${oldX}px`;
      clone.style.top = `${oldY}px`;
      clone.style.width = `${prevItem.width}px`;
      clone.style.height = `${prevItem.height}px`;
      clone.style.margin = '0';
      clone.style.zIndex = '20';
      clone.style.willChange = 'transform, opacity';

      grid.appendChild(clone);
      activeClonesRef.current.add(clone);

      const exitMs = Math.max(40, Math.round(ms * 0.35));
      const exitAnim = clone.animate(
        [
          { transform: 'translate3d(0, 0, 0)', opacity: 1 },
          { transform: `translate3d(${exitDir * 48}px, 0, 0)`, opacity: 0 },
        ],
        { duration: exitMs, easing: EASE_SHIFT, fill: 'forwards' },
      );
      const removeClone = () => {
        clone.remove();
        activeClonesRef.current.delete(clone);
      };
      exitAnim.addEventListener('finish', removeClone, { once: true });
      exitAnim.addEventListener('cancel', removeClone, { once: true });
      trackAnim(exitAnim);

      const enterAnim = el.animate(
        [
          { transform: `translate3d(${enterFromDir * 48}px, 0, 0)`, opacity: 0, offset: 0 },
          { transform: `translate3d(${enterFromDir * 48}px, 0, 0)`, opacity: 0, offset: 0.45 },
          { transform: 'translate3d(0, 0, 0)', opacity: 1, offset: 1 },
        ],
        { duration: ms, easing: EASE_MORPH },
      );
      trackAnim(enterAnim);
    });
  }, [basesSig]);

  return (
    <div ref={viewRootRef} className="flex h-full flex-col gap-3.5">
      <HCard className="flex shrink-0 flex-col p-4">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex size-8 items-center justify-center rounded-xl bg-zinc-900/[0.06] text-zinc-700 ring-1 ring-inset ring-zinc-900/8 dark:bg-white/[0.07] dark:text-zinc-200 dark:ring-white/10">
              <ViewfinderCircleIcon className="size-4.5" />
            </div>
            <span className="text-sm font-bold text-zinc-900 dark:text-white">{tr('光学基站管理')}</span>
            <HBadge tone="zinc" className="font-mono tabular-nums">
              {unifiedBases.length} {tr('台')}
            </HBadge>

            {!liveState ? (
              <HBadge tone="zinc">{tr('等待定位驱动连接')}</HBadge>
            ) : !bleServiceRunning ? (
              <HBadge tone="amber" title={tr(bleStatus?.error || '蓝牙辅助进程尚未启动')}>
                {tr('蓝牙服务离线')}
              </HBadge>
            ) : bleStatus?.library === false ? (
              <HBadge tone="rose">{tr('缺少蓝牙组件')}</HBadge>
            ) : !bleStatus?.adapter ? (
              <HBadge tone="amber">{tr('未检测到蓝牙适配器')}</HBadge>
            ) : null}

            {bleStatus?.scanning && <HBadge tone="sky">{tr('扫描中...')}</HBadge>}
            {bleStatus?.waking && <HBadge tone="amber">{tr('正在唤醒基站...')}</HBadge>}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {bleAdapterReady && (
              <>
                <HButton
                  variant="secondary"
                  size="xs"
                  disabled={!bleManageOn || Boolean(bleStatus?.scanning) || bleCmdBusy}
                  onClick={() =>
                    void sendTelemetryCmd({ cmd: 'baseScan' })
                      .then(() => toast('已发起蓝牙基站扫描'))
                      .catch((e) => toast(String(e), true))
                  }
                >
                  <ArrowPathIcon
                    className={`size-3.5 ${bleStatus?.scanning ? 'animate-spin' : ''}`}
                  />
                  {tr('扫描蓝牙')}
                </HButton>
                <HButton
                  variant="soft"
                  size="xs"
                  disabled={!bleManageOn || roomPowerTargets.length === 0 || bleCmdBusy}
                  onClick={() => void sendPowerAll('on')}
                >
                  <BoltIcon className="size-3.5" />
                  {tr('唤醒本房间（')}{roomPowerTargets.length} {tr('台）')}
                </HButton>
                <HButton
                  variant="secondary"
                  size="xs"
                  disabled={!bleManageOn || roomPowerTargets.length === 0 || bleCmdBusy}
                  onClick={() =>
                    void sendPowerAll(bleStatus?.sleep === 'off' ? 'off' : 'standby')
                  }
                >
                  <MoonIcon className="size-3.5" />
                  {tr(bleStatus?.sleep === 'off' ? '本房间关机' : '本房间待机')}（{roomPowerTargets.length} {tr('台）')}
                </HButton>
              </>
            )}

            <HButton
              variant="primary"
              size="xs"
              disabled={
                resolving ||
                !liveState ||
                !bases.some((b) => b.lh2) ||
                (bleServiceRunning && !bleManageOn)
              }
              title={
                tr(bleServiceRunning && !bleManageOn
                  ? '请先开启「蓝牙电源与信道管理」开关'
                  : '自动检查并错开同信道 2.0 基站')
              }
              onClick={() => void resolveConflicts()}
            >
              <SparklesIcon className="size-3.5" />
              {tr(resolving ? '调整中…' : '自动解决信道冲突')}
            </HButton>
          </div>
        </div>

        {/* BLE Auto Power & Sleep Settings Row */}
        <HCollapse open={Boolean(liveState)} innerClassName="pt-3">
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-zinc-900/[0.08] pt-2.5 text-xs dark:border-white/10">
            <div className="flex flex-wrap items-center gap-4">
              <span className="inline-flex items-center gap-1">
                <label className="inline-flex items-center gap-2 text-zinc-700 dark:text-zinc-200">
                  <HSwitch
                    ariaLabel="蓝牙电源与信道管理"
                    checked={effectiveBleManage}
                    disabled={bleCmdBusy || !bleServiceRunning}
                    onChange={(v) => void updateBaseBleSettings({ manage: v })}
                  />
                  <span className="font-semibold">{tr('蓝牙电源与信道管理')}</span>
                </label>
                <ControlHelp label="蓝牙电源与信道管理" text="通过蓝牙控制基站电源和信道。关闭后，XJBHouse 不再自动管理基站。" />
              </span>

              <span className="inline-flex items-center gap-1">
                <label className="inline-flex items-center gap-2 text-zinc-700 dark:text-zinc-200">
                  <HSwitch
                    ariaLabel="随 SteamVR 自动开关机"
                    checked={effectiveBleAutoPower}
                    disabled={bleCmdBusy || !effectiveBleManage || !bleServiceRunning}
                    onChange={(v) => void updateBaseBleSettings({ autoPower: v })}
                  />
                  <span className="font-medium">{tr('随 SteamVR 自动开关机')}</span>
                </label>
                <ControlHelp label="随 SteamVR 自动开关机" text="启动 SteamVR 时唤醒基站，退出时按设置让 2.0 基站待机或关机。" />
              </span>
            </div>

            <div className="flex items-center gap-2">
              <span className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400">
                {tr('退出 SteamVR 时 2.0 基站')}
              </span>
              <HSegmented<'standby' | 'off'>
                value={effectiveBleSleep}
                disabled={bleCmdBusy || !effectiveBleManage || !bleServiceRunning}
                items={[
                  { id: 'standby', label: '待机 (推荐)' },
                  { id: 'off', label: '关机' },
                ]}
                onChange={(v) => void updateBaseBleSettings({ sleep: v })}
              />
            </div>
          </div>
        </HCollapse>

        <HCollapse open={Boolean(bleStatus?.error)} innerClassName="pt-2.5">
          <div className="flex items-center gap-2 rounded-xl bg-amber-500/[0.10] px-3 py-1.5 text-xs text-amber-900 ring-1 ring-inset ring-amber-500/25 dark:bg-amber-400/[0.09] dark:text-amber-200 dark:ring-amber-300/22">
            <ExclamationTriangleIcon className="size-3.5 shrink-0 text-amber-600 dark:text-amber-300" />
            <span className="truncate">{tr(bleStatus?.error)}</span>
          </div>
        </HCollapse>
      </HCard>

      {unifiedBases.length === 0 ? (
        <HCard className="flex flex-1 items-center justify-center p-10 text-xs font-medium text-zinc-500 dark:text-zinc-400">
          {tr(liveState
            ? bleManageOn
              ? '未检测到基站，请点击右上角「扫描蓝牙」或开启基站电源'
              : '还没收到基站的光学信号（开启上方「蓝牙电源与信道管理」可自动扫描并唤醒休眠基站）'
            : '未连接定位驱动或还没收到基站的光学信号')}
        </HCard>
      ) : (
        <div
          ref={gridRef}
          className="relative grid min-h-0 grid-cols-2 gap-4 overflow-x-hidden overflow-y-auto pr-0.5"
        >
          {unifiedBases.map((item) => {
            const b = item.optical;
            const st = item.ble;
            const curCh = b ? Number(b.channel) || 1 : 1;
            const chosenCh = targetChMap[item.key] ?? curCh;
            const isBusy = busySerial === item.key || busySerial === item.bleTarget || Boolean(st?.busy);
            const remark = baseNames[item.serial] || '';
            const isEditing = editingSerial === item.serial;
            const canPowerBle = bleManageOn;
            const canChannelBle = item.lh2 && (bleServiceRunning ? bleManageOn : true);
            const isOnline = Boolean(b && visibleBases?.has(b.serial));

            return (
              <div key={item.key} data-base-id={item.key} className="flex flex-col">
                <HCard
                  className={`flex h-full flex-1 flex-col justify-between gap-3.5 p-4.5 transition-all ${
                    isOnline ? '' : 'opacity-60 saturate-0 hover:opacity-85'
                  }`}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <HCollapse open={isEditing} unmountOnExit>
                        <div className="space-y-2 p-0.5">
                          <div className="flex items-center gap-1.5">
                            <input
                              type="text"
                              value={editingDraft}
                              maxLength={18}
                              autoFocus
                              placeholder={tr('输入备注，如：左前 / 床头')}
                              onChange={(e) => setEditingDraft(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                  e.preventDefault();
                                  commitEditName(item.serial, editingDraft);
                                } else if (e.key === 'Escape') {
                                  e.preventDefault();
                                  cancelEditName();
                                }
                              }}
                              className="glass-well min-w-0 flex-1 rounded-lg px-2.5 py-1 text-sm font-semibold text-zinc-900 placeholder:font-normal placeholder:text-zinc-400 focus:ring-2 focus:ring-[var(--xjb-accent)] focus:outline-none dark:text-white dark:placeholder:text-zinc-500"
                            />
                            <button
                              type="button"
                              title={tr('保存备注')}
                              onClick={() => commitEditName(item.serial, editingDraft)}
                              className="xjb-btn-primary inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-lg"
                            >
                              <CheckIcon className="size-4" />
                            </button>
                            <button
                              type="button"
                              title={tr('取消')}
                              onClick={cancelEditName}
                              className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-lg bg-zinc-900/[0.06] text-zinc-600 transition-colors hover:bg-zinc-900/[0.12] hover:text-zinc-900 dark:bg-white/[0.08] dark:text-zinc-300 dark:hover:bg-white/[0.14] dark:hover:text-white"
                            >
                              <XMarkIcon className="size-4" />
                            </button>
                          </div>
                          <div className="flex flex-wrap items-center gap-1">
                            {BASE_NAME_PRESETS.map((preset) => (
                              <button
                                key={preset}
                                type="button"
                                onClick={() => commitEditName(item.serial, preset)}
                                className="cursor-pointer rounded-md bg-zinc-900/[0.05] px-2 py-0.5 text-[11px] font-medium text-zinc-600 transition-colors hover:bg-[var(--xjb-accent)] hover:text-[var(--xjb-accent-fg)] dark:bg-white/[0.07] dark:text-zinc-300"
                              >
                                {tr(preset)}
                              </button>
                            ))}
                            {remark && (
                              <button
                                type="button"
                                onClick={() => commitEditName(item.serial, '')}
                                className="cursor-pointer rounded-md px-2 py-0.5 text-[11px] font-medium text-rose-600 transition-colors hover:bg-rose-500/12 dark:text-rose-300"
                              >
                                {tr('清空')}
                              </button>
                            )}
                          </div>
                        </div>
                      </HCollapse>

                      <HCollapse open={!isEditing}>
                        <div>
                          <div className="flex flex-wrap items-center gap-2">
                            <button
                              type="button"
                              onClick={() => startEditName(item.serial)}
                              title={tr('点击编辑基站备注')}
                              className="group inline-flex min-w-0 cursor-pointer items-center gap-1.5 text-left"
                            >
                              <span
                                className={`truncate text-base font-bold transition-colors group-hover:text-[var(--xjb-accent)] ${
                                  isOnline
                                    ? 'text-zinc-900 dark:text-white'
                                    : 'text-zinc-400 dark:text-zinc-500'
                                } ${remark ? '' : 'font-mono'}`}
                              >
                                {remark || item.serial}
                              </span>
                              <PencilSquareIcon className="size-3.5 shrink-0 text-zinc-400 opacity-70 transition-all group-hover:text-[var(--xjb-accent)] group-hover:opacity-100 dark:text-zinc-500" />
                            </button>
                            {remark && (
                              <span className="font-mono text-xs text-zinc-400 dark:text-zinc-500">
                                {item.serial}
                              </span>
                            )}
                          </div>
                          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                            <HBadge tone="zinc">
                              {tr(item.lh2
                                ? 'Lighthouse 2.0'
                                : `Lighthouse 1.0${b?.mode || b?.channel ? ` (${b.mode || b.channel})` : ''}`)}
                            </HBadge>
                          </div>
                        </div>
                      </HCollapse>
                    </div>
                    <span
                      className={`shrink-0 rounded-xl px-3 py-1 font-mono text-sm font-bold ring-1 ring-inset ${
                        isOnline
                          ? 'bg-zinc-900/[0.06] text-zinc-900 ring-zinc-900/12 dark:bg-white/[0.08] dark:text-zinc-100 dark:ring-white/14'
                          : 'bg-zinc-500/10 text-zinc-400 ring-zinc-500/15 dark:bg-white/[0.04] dark:text-zinc-500 dark:ring-white/[0.08]'
                      }`}
                    >
                      {tr(b ? `Ch ${b.channel || '?'}` : '蓝牙')}
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <HBadge tone={isOnline ? 'emerald' : 'zinc'}>{tr(isOnline ? '近期可见' : !visibleBases ? '暂无光学数据' : '近期未观测')}</HBadge>
                    {b?.seen && <span>{tr('本次已发现')}</span>}
                    {st && <span>{tr('蓝牙')} · {st.busy ? tr('处理中') : st.error || (st.action ? tr(st.action) : tr('已发现'))}</span>}
                  </div>
                  {b ? (
                    <div className="glass-well grid grid-cols-3 gap-2 rounded-2xl p-3 font-mono text-xs tabular-nums">
                      <div>
                        <div className="text-[11px] text-zinc-500 dark:text-zinc-400">{tr('空间位置')}</div>
                        <div
                          className={`mt-0.5 font-semibold ${
                            isOnline
                              ? 'text-zinc-800 dark:text-zinc-100'
                              : 'text-zinc-400 dark:text-zinc-500'
                          }`}
                        >
                          {tr(Array.isArray(b.p) && b.p.length >= 3 && b.p.every(Number.isFinite)
                            ? `${b.p[0].toFixed(2)}, ${b.p[1].toFixed(2)}, ${b.p[2].toFixed(2)}`
                            : '--')}
                        </div>
                      </div>
                      <div>
                        <div className="text-[11px] text-zinc-500 dark:text-zinc-400">{tr('位置不确定度')}</div>
                        <div
                          className={`mt-0.5 font-semibold ${
                            isOnline
                              ? 'text-zinc-800 dark:text-zinc-100'
                              : 'text-zinc-400 dark:text-zinc-500'
                          }`}
                        >
                          {Number.isFinite(b.sigma) ? `${(b.sigma * 1000).toFixed(2)} mm` : '--'}
                        </div>
                      </div>
                      <div>
                        <div className="text-[11px] text-zinc-500 dark:text-zinc-400">{tr('有效观测')}</div>
                        <div
                          className={`mt-0.5 font-semibold ${
                            isOnline
                              ? 'text-zinc-800 dark:text-zinc-100'
                              : 'text-zinc-400 dark:text-zinc-500'
                          }`}
                        >
                          {b.observations}
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div className="glass-well rounded-2xl px-3 py-2.5 text-xs text-zinc-500 dark:text-zinc-400">
                      {tr('基站当前处于休眠或未被光学观测到，可通过下方蓝牙按钮直接唤醒。')}
                    </div>
                  )}

                  {st?.error && (
                    <div className="truncate text-[11px] font-medium text-rose-600 dark:text-rose-400">
                      {tr('蓝牙错误：')}{tr(st.error)}
                    </div>
                  )}

                  {/* Per-Station BLE Power & LH2 Channel Controls */}
                  {item.lh2 ? (
                    <div className="border-t border-zinc-900/[0.08] pt-3 dark:border-white/10">
                      <HCollapse open={canPowerBle} innerClassName="pb-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="mr-1 text-[11px] font-semibold text-zinc-500 dark:text-zinc-400">
                            {tr('蓝牙电源')}
                          </span>
                          <HButton
                            variant="soft"
                            size="xs"
                            disabled={isBusy}
                            onClick={() =>
                              void sendPowerTo(
                                item.bleTarget,
                                remark ? `${remark} (${item.serial})` : item.serial,
                                'on',
                              )
                            }
                          >
                            <BoltIcon className="size-3" />
                            {tr('开机')}
                          </HButton>
                          <HButton
                            variant="secondary"
                            size="xs"
                            disabled={isBusy}
                            onClick={() =>
                              void sendPowerTo(
                                item.bleTarget,
                                remark ? `${remark} (${item.serial})` : item.serial,
                                'standby',
                              )
                            }
                          >
                            <MoonIcon className="size-3" />
                            {tr('待机')}
                          </HButton>
                          <HButton
                            variant="secondary"
                            size="xs"
                            disabled={isBusy}
                            onClick={() =>
                              void sendPowerTo(
                                item.bleTarget,
                                remark ? `${remark} (${item.serial})` : item.serial,
                                'off',
                              )
                            }
                          >
                            <PowerIcon className="size-3" />
                            {tr('关机')}
                          </HButton>
                        </div>
                      </HCollapse>

                      <div className="flex flex-wrap items-center gap-2">
                        <HSelect
                          value={chosenCh}
                          options={CH_OPTIONS}
                          disabled={!canChannelBle || isBusy}
                          onChange={(v) => setTargetChMap((prev) => ({ ...prev, [item.key]: v }))}
                          className="w-32"
                        />
                        <HButton
                          variant={canChannelBle ? 'primary' : 'secondary'}
                          size="xs"
                          disabled={!canChannelBle || isBusy}
                          onClick={async () => {
                            if (!canChannelBle) return;
                            setBusySerial(item.key);
                            try {
                              if (bleServiceRunning) {
                                await sendTelemetryCmd({
                                  cmd: 'baseChannel',
                                  serial: item.bleTarget,
                                  channel: chosenCh,
                                }, true);
                              } else {
                                await callBridge('ble.set_base_channel', {
                                  serial: item.serial,
                                  from: curCh,
                                  to: chosenCh,
                                });
                              }
                              toast(
                                `基站 ${remark ? `${remark} (${item.serial})` : item.serial} ${bleServiceRunning ? '已提交信道设置' : '已写入信道'} ${chosenCh}`,
                              );
                            } catch (e) {
                              toast(String(e), true);
                            } finally {
                              setBusySerial(null);
                            }
                          }}
                        >
                          {tr(isBusy ? '写入中...' : '蓝牙写入信道')}
                        </HButton>
                        {bleServiceRunning && !bleManageOn && (
                          <span className="ml-auto text-[11px] font-medium text-zinc-400 dark:text-zinc-500">
                            {tr('请先开启「蓝牙电源与信道管理」')}
                          </span>
                        )}
                      </div>
                    </div>
                  ) : (
                    <HCollapse open={canPowerBle}>
                      <div className="flex flex-wrap items-center gap-1.5 border-t border-zinc-900/[0.08] pt-3 dark:border-white/10">
                        <span className="mr-1 text-[11px] font-semibold text-zinc-500 dark:text-zinc-400">
                          {tr('蓝牙电源')}
                        </span>
                        <HButton
                          variant="soft"
                          size="xs"
                          disabled={isBusy}
                          onClick={() =>
                            void sendPowerTo(
                              item.bleTarget,
                              remark ? `${remark} (${item.serial})` : item.serial,
                              'on',
                            )
                          }
                        >
                          <BoltIcon className="size-3" />
                          {tr('开机')}
                        </HButton>
                        <HButton
                          variant="secondary"
                          size="xs"
                          disabled={isBusy}
                          onClick={() =>
                            void sendPowerTo(
                              item.bleTarget,
                              remark ? `${remark} (${item.serial})` : item.serial,
                              'off',
                            )
                          }
                        >
                          <PowerIcon className="size-3" />
                          {tr('关机')}
                        </HButton>
                      </div>
                    </HCollapse>
                  )}
                </HCard>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
