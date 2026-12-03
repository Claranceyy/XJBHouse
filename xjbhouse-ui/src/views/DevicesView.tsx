import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { BoltIcon, PowerIcon, TrashIcon, WifiIcon } from '@heroicons/react/20/solid';
import { callBridge, sendTelemetryCmd } from '../backend';
import {
  HBadge,
  HButton,
  HCard,
  HConfirmDialog,
  HInput,
  HSelect,
  HSwitch,
} from '../components/ui';
import {
  EASE_MORPH,
  EASE_SHIFT,
  MOTION_DURATIONS,
  REDUCED_FADE_MS,
  captureFlipRects,
  getMotionDuration,
  playFlipTranslations,
  prefersReducedMotion,
} from '../lib/motion';
import { RfAndTopologyRenderer } from '../render_rf';
import type { BridgeDongle, TelemetryState } from '../types';

function fmtFwHex(v: number): string {
  return v ? `0x${v.toString(16).toUpperCase().padStart(4, '0')}` : '--';
}

interface FlipSnapshot {
  rects: Map<string, DOMRect>;
  containerLeft: number;
  containerTop: number;
  selfScrollLeft: number;
  selfScrollTop: number;
  resizeWidth: number;
  resizeHeight: number;
}

function getRunningWaapiAnimations(el: HTMLElement): Animation[] {
  if (typeof el.getAnimations !== 'function') return [];
  return el.getAnimations().filter((anim) => {
    if (typeof CSSTransition !== 'undefined' && anim instanceof CSSTransition) return false;
    if (typeof CSSAnimation !== 'undefined' && anim instanceof CSSAnimation) return false;
    return anim.playState === 'running' || anim.playState === 'paused';
  });
}

function cancelFlipAnimations(container: HTMLElement | null): void {
  if (!container) return;
  container.querySelectorAll<HTMLElement>('[data-flip-id]').forEach((el) => {
    getRunningWaapiAnimations(el).forEach((anim) => anim.cancel());
  });
}

function captureFlipSnapshot(
  container: HTMLElement,
  resizeTarget: HTMLElement,
): FlipSnapshot {
  const cRect = container.getBoundingClientRect();
  const rRect = resizeTarget.getBoundingClientRect();
  return {
    rects: captureFlipRects(container, 'data-flip-id'),
    containerLeft: cRect.left,
    containerTop: cRect.top,
    selfScrollLeft: container.scrollLeft,
    selfScrollTop: container.scrollTop,
    resizeWidth: rRect.width,
    resizeHeight: rRect.height,
  };
}

function useFlipList(
  containerRef: React.RefObject<HTMLElement | null>,
  resizeTargetRef: React.RefObject<HTMLElement | null>,
  scrollParentRef: React.RefObject<HTMLElement | null>,
  signature: string,
  opts?: { fadeOnReducedChange?: boolean },
): void {
  const mountedRef = useRef(false);
  const prevSigRef = useRef(signature);
  const prevSnapRef = useRef<FlipSnapshot | null>(null);
  const resizeSuppressUntilRef = useRef(0);
  const lastObservedSizeRef = useRef<{ w: number; h: number } | null>(null);

  useEffect(() => {
    const container = containerRef.current;
    const resizeTarget = resizeTargetRef.current ?? container;
    const scrollParent = scrollParentRef.current;
    if (!container || !resizeTarget) return;

    const handleResize = () => {
      resizeSuppressUntilRef.current = performance.now() + 200;
      cancelFlipAnimations(container);
      prevSnapRef.current = captureFlipSnapshot(container, resizeTarget);
    };

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => {
        const rect = resizeTarget.getBoundingClientRect();
        const prevSize = lastObservedSizeRef.current;
        if (!prevSize) {
          lastObservedSizeRef.current = { w: rect.width, h: rect.height };
          return;
        }
        if (Math.abs(rect.width - prevSize.w) > 0.5 || Math.abs(rect.height - prevSize.h) > 0.5) {
          lastObservedSizeRef.current = { w: rect.width, h: rect.height };
          handleResize();
        }
      });
      ro.observe(resizeTarget);
    }

    const onScroll = () => {
      if (!containerRef.current || !resizeTargetRef.current) return;
      const hasActive = Array.from(
        containerRef.current.querySelectorAll<HTMLElement>('[data-flip-id]'),
      ).some((el) => getRunningWaapiAnimations(el).length > 0);
      if (!hasActive) {
        prevSnapRef.current = captureFlipSnapshot(containerRef.current, resizeTargetRef.current);
      }
    };

    window.addEventListener('resize', handleResize, { passive: true });
    scrollParent?.addEventListener('scroll', onScroll, { passive: true });

    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', handleResize);
      scrollParent?.removeEventListener('scroll', onScroll);
    };
  }, [containerRef, resizeTargetRef, scrollParentRef]);

  useLayoutEffect(() => {
    const container = containerRef.current;
    const resizeTarget = resizeTargetRef.current ?? container;
    if (!container || !resizeTarget) return;

    if (!mountedRef.current) {
      mountedRef.current = true;
      prevSigRef.current = signature;
      prevSnapRef.current = captureFlipSnapshot(container, resizeTarget);
      return;
    }

    if (prevSigRef.current === signature) return;
    prevSigRef.current = signature;

    const prev = prevSnapRef.current;

    // Capture live visual transform offsets before canceling in-flight FLIP animations
    const liveOffsets = new Map<string, { x: number; y: number }>();
    container.querySelectorAll<HTMLElement>('[data-flip-id]').forEach((el) => {
      const id = el.getAttribute('data-flip-id');
      if (!id) return;
      const anims = getRunningWaapiAnimations(el);
      if (anims.length > 0) {
        const tf = window.getComputedStyle(el).transform;
        if (tf && tf !== 'none') {
          try {
            const m = new DOMMatrixReadOnly(tf);
            liveOffsets.set(id, { x: m.m41, y: m.m42 });
          } catch {
            // ignore non-parseable transform
          }
        }
        anims.forEach((anim) => anim.cancel());
      }
    });

    // Capture resting layout rects before starting new animations
    const nextSnap = captureFlipSnapshot(container, resizeTarget);
    prevSnapRef.current = nextSnap;

    // Static exemption for window/panel resize
    if (
      !prev ||
      performance.now() < resizeSuppressUntilRef.current ||
      Math.abs(nextSnap.resizeWidth - prev.resizeWidth) > 1 ||
      Math.abs(nextSnap.resizeHeight - prev.resizeHeight) > 1
    ) {
      return;
    }

    // Compensate for scroll container offset & ancestor layout shifts
    const shiftX =
      nextSnap.containerLeft - prev.containerLeft - (nextSnap.selfScrollLeft - prev.selfScrollLeft);
    const shiftY =
      nextSnap.containerTop - prev.containerTop - (nextSnap.selfScrollTop - prev.selfScrollTop);

    const adjustedPrevRects = new Map<string, DOMRect>();
    prev.rects.forEach((r, id) => {
      const live = liveOffsets.get(id);
      adjustedPrevRects.set(
        id,
        new DOMRect(
          r.left + shiftX + (live?.x ?? 0),
          r.top + shiftY + (live?.y ?? 0),
          r.width,
          r.height,
        ),
      );
    });

    const reduced = prefersReducedMotion();
    if (adjustedPrevRects.size > 0) {
      playFlipTranslations(container, adjustedPrevRects, {
        attr: 'data-flip-id',
        desktopMs: MOTION_DURATIONS.reflow.desktop,
        keyboardMs: MOTION_DURATIONS.reflow.keyboard,
        easing: EASE_SHIFT,
        animateEnter: true,
      });

      if (reduced && opts?.fadeOnReducedChange) {
        container.querySelectorAll<HTMLElement>('[data-flip-id]').forEach((el) => {
          el.animate([{ opacity: 0.35 }, { opacity: 1 }], {
            duration: REDUCED_FADE_MS,
            easing: 'ease-out',
          });
        });
      }
    } else if (nextSnap.rects.size > 0) {
      // Transitioned from empty state to populated items after mount
      const ms = getMotionDuration(
        MOTION_DURATIONS.reflow.desktop,
        MOTION_DURATIONS.reflow.keyboard,
      );
      container.querySelectorAll<HTMLElement>('[data-flip-id]').forEach((el) => {
        el.animate(
          reduced
            ? [{ opacity: 0 }, { opacity: 1 }]
            : [
                { opacity: 0, transform: 'translate3d(0, 10px, 0) scale(0.98)' },
                { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' },
              ],
          { duration: reduced ? REDUCED_FADE_MS : ms, easing: reduced ? 'ease-out' : EASE_MORPH },
        );
      });
    }
  }, [containerRef, resizeTargetRef, signature, opts?.fadeOnReducedChange]);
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
  const leftColRef = useRef<HTMLDivElement | null>(null);
  const roleBodyRef = useRef<HTMLDivElement | null>(null);
  const rightScrollRef = useRef<HTMLDivElement | null>(null);
  const slotsContainerRef = useRef<HTMLDivElement | null>(null);
  const devicesContainerRef = useRef<HTMLDivElement | null>(null);

  const dongle = dongles.find((d) => d.serial === selectedSerial) ?? dongles[0] ?? null;

  const [repMainHex, setRepMainHex] = useState('');
  const [repSatId, setRepSatId] = useState<number>(0);
  const [slotNames, setSlotNames] = useState<Record<string, string>>({});
  const [confirmForgetOpen, setConfirmForgetOpen] = useState(false);
  const [forgetTriggerEl, setForgetTriggerEl] = useState<HTMLElement | null>(null);

  // Keyed structural signatures: ignore telemetry ticks (RSSI/fps/position/battery)
  const slotStateSig = dongle
    ? `${dongle.serial}|${dongle.slots
        .map((sl) => `${sl.slot}:${sl.used ? 1 : 0}:${sl.active ? 1 : 0}`)
        .join(',')}`
    : 'none';
  const deviceKeysSig = liveState ? liveState.devices.map((dv) => dv.serial).join('|') : '';
  const roleSig = dongle ? `${dongle.serial}:${dongle.role}` : 'none';

  useFlipList(slotsContainerRef, rightScrollRef, rightScrollRef, slotStateSig);
  useFlipList(devicesContainerRef, rightScrollRef, rightScrollRef, deviceKeysSig);
  useFlipList(leftColRef, leftColRef, leftColRef, roleSig, { fadeOnReducedChange: true });

  // Soft opacity continuity on repeater/main role content switch (zero layout properties)
  const prevRoleSigRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    const prev = prevRoleSigRef.current;
    prevRoleSigRef.current = roleSig;
    if (prev === null || prev === roleSig) return;
    const body = roleBodyRef.current;
    if (!body) return;
    const reduced = prefersReducedMotion();
    const ms = getMotionDuration(MOTION_DURATIONS.reflow.desktop, MOTION_DURATIONS.reflow.keyboard);
    body.animate([{ opacity: 0.2 }, { opacity: 1 }], {
      duration: reduced ? REDUCED_FADE_MS : ms,
      easing: 'ease-out',
    });
  }, [roleSig]);

  useEffect(() => {
    if (repMainHex || !dongle) return;
    const other = dongles.find(
      (x) => x.serial !== dongle.serial && x.role === 'main' && x.netBase !== '00000000',
    );
    if (other) setRepMainHex(other.netBase);
  }, [dongles, dongle, repMainHex]);

  const drawRef = useRef({ dongle, isDark });
  drawRef.current = { dongle, isDark };

  useEffect(() => {
    let raf = 0;
    const draw = (nowMs: number) => {
      if (topoCanvasRef.current) {
        const { dongle: d, isDark: dark } = drawRef.current;
        const hasRep = Boolean(d && (d.role === 'repeater' || d.satMask !== 0));
        const slots = d
          ? d.slots.map((s) => ({
              slot: s.slot,
              name: s.nickname || s.model || s.serial || s.pairId || 'Empty',
              rssi: s.rssiDongle,
              relayPerSec: s.relayPerSec,
              active: s.active,
              used: s.used,
            }))
          : [];
        rfRenderer.drawTopology(
          topoCanvasRef.current,
          nowMs * 0.001,
          d ? d.boardName : '无接收器',
          hasRep,
          slots,
          dark,
        );
      }
      raf = window.requestAnimationFrame(draw);
    };
    raf = window.requestAnimationFrame(draw);
    return () => window.cancelAnimationFrame(raf);
  }, [rfRenderer]);

  const selectOptions = dongles.map((d) => ({
    value: d.serial,
    label: `${d.boardName} · ${d.serial}`,
    sublabel: `FW ${fmtFwHex(d.firmware)} · ${d.role === 'repeater' ? '中继' : '主收'}`,
  }));

  const toggleSatMask = async (bit: number) => {
    if (!dongle) return;
    try {
      const nextMask = (dongle.satMask ^ (1 << bit)) & 0x03;
      await callBridge('dongles.set_repeaters', { serial: dongle.serial, mask: nextMask, save: true });
      await refreshDongles();
    } catch (e) {
      toast(String(e), true);
    }
  };

  return (
    <div className="flex h-full flex-col gap-4">
      <HCard className="flex shrink-0 flex-wrap items-center justify-between gap-2.5 p-3.5">
        <div className="flex items-center gap-2.5">
          <span className="text-xs font-bold text-zinc-700 dark:text-zinc-200">目标接收器</span>
          <HSelect
            value={dongle?.serial ?? ''}
            options={selectOptions}
            onChange={onSelectSerial}
            placeholder="未检测到 Doorman 接收器"
            className="w-80"
          />
        </div>

        <div className="flex items-center gap-2">
          <HButton
            variant={dongle?.pairing ? 'amber' : 'primary'}
            size="sm"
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
                  toast('已通过驱动开启 30s 配对');
                } catch (e) {
                  toast(String(e), true);
                }
              } else {
                toast('未检测到接收器或在线驱动', true);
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

      <div className="grid min-h-0 flex-1 grid-cols-12 gap-4">
        <div ref={leftColRef} className="col-span-5 flex min-h-0 flex-col gap-4">
          <HCard className="flex min-h-[210px] flex-1 flex-col p-4">
            <div className="mb-3 flex items-center justify-between">
              <span className="text-sm font-bold text-zinc-900 dark:text-white">无线链路拓扑</span>
              {dongle && (
                <HBadge tone="zinc">
                  已连接 {dongle.joined} / 已配对 {dongle.paired}
                </HBadge>
              )}
            </div>
            <div className="glass-well min-h-0 flex-1 overflow-hidden rounded-2xl">
              <canvas ref={topoCanvasRef} className="h-full w-full" />
            </div>
          </HCard>

          <div data-flip-id="role-panel" className="shrink-0">
            <HCard className="space-y-3 p-4">
              <div className="flex items-center justify-between border-b border-zinc-900/[0.08] pb-2.5 dark:border-white/10">
                <span className="text-sm font-bold text-zinc-900 dark:text-white">
                  无线中继器角色 (Repeater)
                </span>
                {dongle ? (
                  <HBadge tone="zinc">
                    {dongle.role === 'repeater'
                      ? `中继 Sat#${dongle.satId}`
                      : `主收 · ${dongle.netBase}`}
                  </HBadge>
                ) : (
                  <HBadge tone="zinc">--</HBadge>
                )}
              </div>

              <div ref={roleBodyRef}>
                {!dongle ? (
                  <div className="text-xs text-zinc-500 dark:text-zinc-400">
                    未检测到 Doorman 接收器
                  </div>
                ) : dongle.role === 'repeater' ? (
                  <div className="glass-well flex items-center justify-between rounded-2xl p-3">
                    <div className="text-xs text-zinc-700 dark:text-zinc-200">
                      目标主收{' '}
                      <span className="font-mono font-bold text-zinc-600 dark:text-zinc-300">
                        {dongle.mainBase}
                      </span>{' '}
                      · {dongle.satSynced ? `已同步 (${dongle.satMainRssi}dBm)` : '未同步'}
                    </div>
                    <HButton
                      variant="soft"
                      size="sm"
                      onClick={async () => {
                        try {
                          await callBridge('dongles.set_role', {
                            serial: dongle.serial,
                            role: 0,
                            satId: 0,
                            mainBase: '0',
                          });
                          toast('已切回主接收器角色');
                          await refreshDongles();
                        } catch (e) {
                          toast(String(e), true);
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
                        const rs = dongle.relaySats[id];
                        return (
                          <div
                            key={id}
                            className="glass-well flex items-center justify-between rounded-2xl p-3"
                          >
                            <div>
                              <div className="text-xs font-semibold text-zinc-800 dark:text-zinc-100">
                                中继槽 #{id}
                              </div>
                              <div className="mt-0.5 font-mono text-[11px] tabular-nums text-zinc-500 dark:text-zinc-400">
                                {rs ? `${rs.acceptedPerSec.toFixed(0)} pkt/s` : '--'}
                              </div>
                            </div>
                            <HSwitch checked={enabled} onChange={() => void toggleSatMask(id)} />
                          </div>
                        );
                      })}
                    </div>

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
                        className="w-28"
                      />
                      <HButton
                        variant="secondary"
                        size="sm"
                        onClick={async () => {
                          const hex = repMainHex.trim();
                          if (!/^[0-9a-fA-F]{6,8}$/.test(hex) || /^0+$/.test(hex)) {
                            toast('请输入有效的主接收器 NetBase 地址', true);
                            return;
                          }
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
                          }
                        }}
                      >
                        设为中继
                      </HButton>
                    </div>
                  </div>
                )}
              </div>
            </HCard>
          </div>
        </div>

        {/* Right: Slots + SteamVR Devices */}
        <div
          ref={rightScrollRef}
          className="col-span-7 flex min-h-0 flex-col gap-4 overflow-y-auto pr-0.5"
        >
          <HCard className="space-y-3 p-4">
            <div className="border-b border-zinc-900/[0.08] pb-2.5 text-sm font-bold text-zinc-900 dark:border-white/10 dark:text-white">
              Doorman 接收器槽位
            </div>

            <div ref={slotsContainerRef}>
              {!dongle ? (
                <div className="glass-well rounded-2xl py-6 text-center text-xs text-zinc-500 dark:text-zinc-400">
                  未检测到 Doorman 接收器
                </div>
              ) : (
                <div className="space-y-2">
                  {dongle.slots.map((sl) => {
                    const key = `${dongle.serial}:${sl.slot}`;
                    const draftName = slotNames[key] ?? sl.nickname ?? '';
                    const title = sl.used
                      ? sl.nickname || sl.model || sl.serial || sl.pairId
                      : '空槽位';
                    return (
                      <div
                        key={sl.slot}
                        data-flip-id={`slot-${sl.slot}`}
                        className={`flex flex-wrap items-center justify-between gap-2 rounded-2xl p-3 ring-1 ring-inset transition-colors ${
                          sl.active
                            ? 'bg-zinc-900/[0.06] ring-zinc-900/16 dark:bg-white/[0.07] dark:ring-white/16'
                            : 'bg-white/55 ring-zinc-900/[0.08] dark:bg-white/[0.045] dark:ring-white/10'
                        }`}
                      >
                        <div>
                          <div className="flex items-center gap-2 text-xs font-bold text-zinc-900 dark:text-white">
                            <span className="rounded-md bg-zinc-900/[0.07] px-2 py-0.5 font-mono text-[11px] text-zinc-700 dark:bg-white/[0.08] dark:text-zinc-200">
                              S{sl.slot}
                            </span>
                            <span>{title}</span>
                            {sl.active && (
                              <HBadge tone="emerald" dot>
                                在线
                              </HBadge>
                            )}
                          </div>
                          <div className="mt-1 font-mono text-[11px] tabular-nums text-zinc-500 dark:text-zinc-400">
                            {sl.active
                              ? `RSSI ${sl.rssiDongle}dBm · ${sl.framesPerSec.toFixed(0)} fps · 丢包 ${sl.lossPercent.toFixed(1)}% · IMU ${sl.imuHz.toFixed(0)}Hz`
                              : sl.used
                                ? `已绑定 (${sl.pairId}) · 离线`
                                : '未绑定设备'}
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5">
                          <HInput
                            value={draftName}
                            onChange={(v) => setSlotNames((prev) => ({ ...prev, [key]: v }))}
                            placeholder="备注名"
                            className="w-24 py-1"
                          />
                          <HButton
                            variant="secondary"
                            size="xs"
                            onClick={async () => {
                              try {
                                await callBridge('dongles.set_name', {
                                  serial: dongle.serial,
                                  slot: sl.slot,
                                  name: draftName.trim(),
                                });
                                toast('槽位名称已保存');
                                await refreshDongles();
                              } catch (e) {
                                toast(String(e), true);
                              }
                            }}
                          >
                            改名
                          </HButton>
                          <HButton
                            variant="soft"
                            size="xs"
                            onClick={async () => {
                              try {
                                await callBridge('dongles.pair', {
                                  serial: dongle.serial,
                                  seconds: 30,
                                  slot: sl.slot,
                                });
                                await refreshDongles();
                              } catch (e) {
                                toast(String(e), true);
                              }
                            }}
                          >
                            配对
                          </HButton>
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
                </div>
              )}
            </div>
          </HCard>

          <HCard className="space-y-3 p-4">
            <div className="border-b border-zinc-900/[0.08] pb-2.5 text-sm font-bold text-zinc-900 dark:border-white/10 dark:text-white">
              SteamVR 在线追踪设备
            </div>

            <div ref={devicesContainerRef}>
              {!liveState || liveState.devices.length === 0 ? (
                <div className="glass-well rounded-2xl py-6 text-center text-xs text-zinc-500 dark:text-zinc-400">
                  未连接定位驱动或暂无在线追踪设备
                </div>
              ) : (
                <div className="space-y-2">
                  {liveState.devices.map((dv) => {
                    const bat =
                      dv.battery !== null
                        ? `${Math.round(dv.battery * 100)}%${dv.charging ? ' 充电中' : ''}`
                        : '--';
                    const pos = dv.valid
                      ? `[${dv.p[0].toFixed(2)}, ${dv.p[1].toFixed(2)}, ${dv.p[2].toFixed(2)}] m`
                      : dv.state;
                    return (
                      <div
                        key={dv.serial}
                        data-flip-id={`dev-${dv.serial}`}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-2xl bg-white/55 p-3 ring-1 ring-inset ring-zinc-900/[0.08] dark:bg-white/[0.045] dark:ring-white/10"
                      >
                        <div>
                          <div className="flex items-center gap-2 text-xs font-bold text-zinc-900 dark:text-white">
                            <span>{dv.model || dv.serial}</span>
                            <span className="font-mono text-zinc-600 dark:text-zinc-300">
                              {dv.serial}
                            </span>
                          </div>
                          <div className="mt-1 font-mono text-[11px] tabular-nums text-zinc-500 dark:text-zinc-400">
                            电量 {bat} · 观测基站 {dv.basesSeen} · {pos}
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5">
                          <HButton
                            variant="secondary"
                            size="xs"
                            onClick={() =>
                              void sendTelemetryCmd({ cmd: 'identify', serial: dv.serial }).catch(
                                (e) => toast(String(e), true),
                              )
                            }
                          >
                            <BoltIcon className="size-3 text-zinc-600 dark:text-zinc-300" />
                            闪灯震动
                          </HButton>
                          <HButton
                            variant="secondary"
                            size="xs"
                            onClick={() =>
                              void sendTelemetryCmd({
                                cmd: 'enable',
                                serial: dv.serial,
                                enabled: !dv.enabled,
                              }).catch((e) => toast(String(e), true))
                            }
                          >
                            {dv.enabled ? '禁用' : '启用'}
                          </HButton>
                          <HButton
                            variant="secondary"
                            size="xs"
                            onClick={() =>
                              void sendTelemetryCmd({
                                cmd: 'imu',
                                serial: dv.serial,
                                enabled: dv.imuDisabled,
                              }).catch((e) => toast(String(e), true))
                            }
                          >
                            {dv.imuDisabled ? '启用 IMU' : '纯光学'}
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
              )}
            </div>
          </HCard>
        </div>
      </div>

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
