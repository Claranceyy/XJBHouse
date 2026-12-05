import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  CheckIcon,
  PencilSquareIcon,
  SparklesIcon,
  ViewfinderCircleIcon,
  XMarkIcon,
} from '@heroicons/react/20/solid';
import { callBridge } from '../backend';
import { HBadge, HButton, HCard, HSelect } from '../components/ui';
import { useBaseNames } from '../lib/baseNames';
import {
  EASE_MORPH,
  EASE_SHIFT,
  MOTION_DURATIONS,
  REDUCED_FADE_MS,
  getMotionDuration,
  prefersReducedMotion,
} from '../lib/motion';
import type { TelemetryState } from '../types';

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
  liveState,
  toast,
}: {
  liveState: TelemetryState | null;
  toast: (msg: string, err?: boolean) => void;
}) {
  const [targetChMap, setTargetChMap] = useState<Record<string, number>>({});
  const [busySerial, setBusySerial] = useState<string | null>(null);
  const [resolving, setResolving] = useState(false);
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
  const basesSig = bases.map((b) => b.serial).join('|');

  const hasHtcHmd = useMemo(() => {
    const hmd = liveState?.hmd;
    if (hmd?.connected) {
      const sig = `${hmd.manufacturer || ''} ${hmd.model || ''} ${hmd.trackingSystem || ''}`;
      if (/\b(htc|vive|cosmos)\b/i.test(sig)) return true;
    }
    return Boolean(
      liveState?.devices?.some(
        (d) => d.role === 'hmd' && d.connected && /\b(htc|vive|cosmos)\b/i.test(d.model || ''),
      ),
    );
  }, [liveState?.hmd, liveState?.devices]);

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
    <div ref={viewRootRef} className="flex h-full flex-col gap-4">
      <HCard className="flex shrink-0 flex-wrap items-center justify-between gap-3 p-4">
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="flex size-9 items-center justify-center rounded-xl bg-zinc-900/[0.06] text-zinc-700 ring-1 ring-inset ring-zinc-900/8 dark:bg-white/[0.07] dark:text-zinc-200 dark:ring-white/10">
            <ViewfinderCircleIcon className="size-5" />
          </div>
          <span className="text-sm font-bold text-zinc-900 dark:text-white">光学基站管理</span>
          <HBadge tone="zinc">{bases.length} 台</HBadge>
          {hasHtcHmd ? (
            <HBadge tone="emerald" dot>
              HTC 头显蓝牙已连接
            </HBadge>
          ) : (
            <HBadge tone="zinc">未检测到 HTC 头显 · 蓝牙调信道已禁用</HBadge>
          )}
        </div>

        <HButton
          variant={hasHtcHmd ? 'primary' : 'secondary'}
          size="sm"
          disabled={!hasHtcHmd || resolving || bases.length === 0}
          onClick={async () => {
            if (!hasHtcHmd || !liveState || bases.length === 0) return;
            setResolving(true);
            try {
              const res = await callBridge<{
                moved: Array<{ serial: string; from: number; to: number }>;
                message?: string;
              }>('ble.auto_resolve_channels', { time: liveState.t, bases });
              if (res.moved && res.moved.length > 0) {
                toast(`已自动调整 ${res.moved.length} 台基站信道`);
              } else {
                toast(res.message || '当前基站信道无冲突');
              }
            } catch (e) {
              toast(String(e), true);
            } finally {
              setResolving(false);
            }
          }}
        >
          <SparklesIcon className="size-3.5" />
          {resolving ? '排布中...' : '蓝牙自动排布冲突信道'}
        </HButton>
      </HCard>

      {bases.length === 0 ? (
        <HCard className="flex flex-1 items-center justify-center p-10 text-xs font-medium text-zinc-500 dark:text-zinc-400">
          未连接定位驱动或尚未观测到光学基站
        </HCard>
      ) : (
        <div
          ref={gridRef}
          className="relative grid min-h-0 grid-cols-2 gap-4 overflow-x-hidden overflow-y-auto pr-0.5"
        >
          {bases.map((b) => {
            const curCh = Number(b.channel) || 1;
            const chosenCh = targetChMap[b.serial] ?? curCh;
            const isBusy = busySerial === b.serial;
            const remark = baseNames[b.serial] || '';
            const isEditing = editingSerial === b.serial;

            return (
              <div key={b.serial} data-base-id={b.serial} className="flex flex-col">
                <HCard className="flex h-full flex-1 flex-col justify-between gap-4 p-5">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      {isEditing ? (
                        <div className="space-y-2">
                          <div className="flex items-center gap-1.5">
                            <input
                              type="text"
                              value={editingDraft}
                              maxLength={18}
                              autoFocus
                              placeholder="输入备注，如：左前 / 床头"
                              onChange={(e) => setEditingDraft(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                  e.preventDefault();
                                  commitEditName(b.serial, editingDraft);
                                } else if (e.key === 'Escape') {
                                  e.preventDefault();
                                  cancelEditName();
                                }
                              }}
                              className="glass-well min-w-0 flex-1 rounded-lg px-2.5 py-1 text-sm font-semibold text-zinc-900 placeholder:font-normal placeholder:text-zinc-400 focus:ring-2 focus:ring-[var(--xjb-accent)] focus:outline-none dark:text-white dark:placeholder:text-zinc-500"
                            />
                            <button
                              type="button"
                              title="保存备注"
                              onClick={() => commitEditName(b.serial, editingDraft)}
                              className="xjb-btn-primary inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-lg"
                            >
                              <CheckIcon className="size-4" />
                            </button>
                            <button
                              type="button"
                              title="取消"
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
                                onClick={() => commitEditName(b.serial, preset)}
                                className="cursor-pointer rounded-md bg-zinc-900/[0.05] px-2 py-0.5 text-[11px] font-medium text-zinc-600 transition-colors hover:bg-[var(--xjb-accent)] hover:text-[var(--xjb-accent-fg)] dark:bg-white/[0.07] dark:text-zinc-300"
                              >
                                {preset}
                              </button>
                            ))}
                            {remark && (
                              <button
                                type="button"
                                onClick={() => commitEditName(b.serial, '')}
                                className="cursor-pointer rounded-md px-2 py-0.5 text-[11px] font-medium text-rose-600 transition-colors hover:bg-rose-500/12 dark:text-rose-300"
                              >
                                清空
                              </button>
                            )}
                          </div>
                        </div>
                      ) : (
                        <>
                          <div className="flex flex-wrap items-center gap-2">
                            <button
                              type="button"
                              onClick={() => startEditName(b.serial)}
                              title="点击编辑基站备注"
                              className="group inline-flex min-w-0 cursor-pointer items-center gap-1.5 text-left"
                            >
                              <span
                                className={`truncate text-base font-bold text-zinc-900 transition-colors group-hover:text-[var(--xjb-accent)] dark:text-white ${
                                  remark ? '' : 'font-mono'
                                }`}
                              >
                                {remark || b.serial}
                              </span>
                              <PencilSquareIcon className="size-3.5 shrink-0 text-zinc-400 opacity-70 transition-all group-hover:text-[var(--xjb-accent)] group-hover:opacity-100 dark:text-zinc-500" />
                            </button>
                            {remark && (
                              <span className="font-mono text-xs text-zinc-400 dark:text-zinc-500">
                                {b.serial}
                              </span>
                            )}
                          </div>
                          <div className="mt-1.5 flex items-center gap-2">
                            <HBadge tone="zinc">
                              {b.lh2 ? 'Lighthouse 2.0' : `Lighthouse 1.0 (${b.mode || b.channel})`}
                            </HBadge>
                            <HBadge tone={b.seen ? 'emerald' : 'zinc'} dot={b.seen}>
                              {b.seen ? '观测中' : '离线'}
                            </HBadge>
                          </div>
                        </>
                      )}
                    </div>
                    <span className="shrink-0 rounded-xl bg-zinc-900/[0.06] px-3 py-1 font-mono text-sm font-bold text-zinc-900 ring-1 ring-inset ring-zinc-900/12 dark:bg-white/[0.08] dark:text-zinc-100 dark:ring-white/14">
                      Ch {b.channel || '?'}
                    </span>
                  </div>

                  <div className="glass-well grid grid-cols-3 gap-2 rounded-2xl p-3 font-mono text-xs tabular-nums">
                    <div>
                      <div className="text-[11px] text-zinc-500 dark:text-zinc-400">空间位置</div>
                      <div className="mt-0.5 font-semibold text-zinc-800 dark:text-zinc-100">
                        {b.p[0].toFixed(2)}, {b.p[1].toFixed(2)}, {b.p[2].toFixed(2)}
                      </div>
                    </div>
                    <div>
                      <div className="text-[11px] text-zinc-500 dark:text-zinc-400">收敛误差</div>
                      <div className="mt-0.5 font-semibold text-zinc-800 dark:text-zinc-100">
                        {(b.sigma * 1000).toFixed(2)} mm
                      </div>
                    </div>
                    <div>
                      <div className="text-[11px] text-zinc-500 dark:text-zinc-400">有效观测</div>
                      <div className="mt-0.5 font-semibold text-zinc-800 dark:text-zinc-100">
                        {b.observations}
                      </div>
                    </div>
                  </div>

                  {b.lh2 && (
                    <div className="flex flex-wrap items-center gap-2 border-t border-zinc-900/[0.08] pt-3 dark:border-white/10">
                      <HSelect
                        value={chosenCh}
                        options={CH_OPTIONS}
                        disabled={!hasHtcHmd || isBusy}
                        onChange={(v) => setTargetChMap((prev) => ({ ...prev, [b.serial]: v }))}
                        className="w-36"
                      />
                      <HButton
                        variant={hasHtcHmd ? 'primary' : 'secondary'}
                        size="sm"
                        disabled={!hasHtcHmd || isBusy}
                        onClick={async () => {
                          if (!hasHtcHmd) return;
                          setBusySerial(b.serial);
                          try {
                            await callBridge('ble.set_base_channel', {
                              serial: b.serial,
                              from: curCh,
                              to: chosenCh,
                            });
                            toast(
                              `基站 ${remark ? `${remark} (${b.serial})` : b.serial} 已切换至信道 ${chosenCh}`,
                            );
                          } catch (e) {
                            toast(String(e), true);
                          } finally {
                            setBusySerial(null);
                          }
                        }}
                      >
                        {isBusy ? '写入中...' : '蓝牙写入信道'}
                      </HButton>
                      {!hasHtcHmd && (
                        <span className="ml-auto text-[11px] font-medium text-zinc-400 dark:text-zinc-500">
                          需 HTC 头显
                        </span>
                      )}
                    </div>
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
