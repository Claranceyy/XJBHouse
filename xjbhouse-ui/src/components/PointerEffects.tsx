import React, { useEffect, useRef, useState } from 'react';
import { prefersReducedMotion, subscribeReducedMotion } from '../lib/motion';

function hashCell(x: number, y: number): number {
  let n = Math.imul(x, 374761393) ^ Math.imul(y, 668265263);
  n = Math.imul(n ^ (n >>> 13), 1274126177);
  return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
}

interface PixelStreamCol {
  col: number;
  speed: number;
  tailLen: number;
  cycleLen: number;
  phase: number;
}

/**
 * Low-Overhead Architectural Backdrop:
 * 1. Pure CSS 0-CPU micro-pixel base grid
 * 2. Pure GPU-composited 8s ambient breathing glow (opacity-only keyframes)
 * 3. Top ~29% strip-only 15 FPS downward-flowing tech pixel stream canvas
 *    (automatically sleeps at 0% CPU/GPU when hidden, paused, or prefers-reduced-motion)
 */
export function PixelAuroraBackdrop({
  isDark,
  accentRgb = null,
  paused = false,
}: {
  isDark: boolean;
  accentRgb?: [number, number, number] | null;
  paused?: boolean;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const darkRef = useRef(isDark);
  darkRef.current = isDark;
  const rgbRef = useRef<[number, number, number] | null>(accentRgb);
  rgbRef.current = accentRgb;
  const pausedRef = useRef(paused);
  pausedRef.current = paused;

  const [docHidden, setDocHidden] = useState<boolean>(() =>
    typeof document !== 'undefined' ? document.hidden : false,
  );
  const syncRunStateRef = useRef<(() => void) | null>(null);
  const drawOnceRef = useRef<((nowMs: number) => void) | null>(null);

  const rgbKey = accentRgb ? `${accentRgb[0]},${accentRgb[1]},${accentRgb[2]}` : 'default';

  useEffect(() => {
    if (!isDark) {
      drawOnceRef.current?.(performance.now());
    }
    syncRunStateRef.current?.();
  }, [isDark, rgbKey]);

  useEffect(() => {
    syncRunStateRef.current?.();
  }, [paused]);

  useEffect(() => {
    const cvs = canvasRef.current;
    if (!cvs) return;
    const ctx = cvs.getContext('2d', { alpha: true });
    if (!ctx) return;

    const CELL = 16;
    const GAP = 2;
    const BOX = CELL - GAP;
    const FRAME_INTERVAL_MS = 66; // ~15 FPS cap for minimal CPU/GPU footprint

    let stripW = 0;
    let stripH = 0;
    let cols = 0;
    let rows = 0;
    let streams: PixelStreamCol[] = [];
    let raf = 0;
    let lastDrawMs = -1e9;
    let reduced = prefersReducedMotion();
    let disposed = false;

    const rebuildGeometry = () => {
      const dpr = window.devicePixelRatio || 1;
      const w = window.innerWidth;
      const h = window.innerHeight;
      if (w <= 0 || h <= 0) return;

      stripW = w;
      stripH = Math.max(176, Math.min(320, Math.ceil(h * 0.3)));
      const targetW = Math.round(stripW * dpr);
      const targetH = Math.round(stripH * dpr);

      if (cvs.width !== targetW || cvs.height !== targetH) {
        cvs.width = targetW;
        cvs.height = targetH;
      }
      cvs.style.height = `${stripH}px`;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      cols = Math.ceil(stripW / CELL) + 1;
      rows = Math.ceil(stripH / CELL);

      // Build deterministic sparse downward tech streams (~28% of columns)
      const nextStreams: PixelStreamCol[] = [];
      for (let c = 0; c < cols; c++) {
        if (hashCell(c, 91) > 0.72) {
          const tailLen = 3.2 + hashCell(c, 31) * 3.4;
          const cycleLen = rows + tailLen + 7 + hashCell(c, 53) * 14;
          nextStreams.push({
            col: c,
            speed: 2.2 + hashCell(c, 17) * 3.1,
            tailLen,
            cycleLen,
            phase: hashCell(c, 73) * cycleLen,
          });
        }
      }
      streams = nextStreams;
    };

    const resolveTone = (dark: boolean, brandRgb: [number, number, number] | null, blend: number) => {
      if (brandRgb) {
        const [br, bg, bb] = brandRgb;
        const mix = dark ? 0.8 : 0.72;
        const neutralR = dark ? 86 : 110;
        const neutralG = dark ? 96 : 120;
        const neutralB = dark ? 112 : 138;
        const shift = (blend - 0.5) * 26;
        return [
          Math.max(0, Math.min(255, br * mix + neutralR * (1 - mix) + shift * 0.7)),
          Math.max(0, Math.min(255, bg * mix + neutralG * (1 - mix) + shift * 0.5)),
          Math.max(0, Math.min(255, bb * mix + neutralB * (1 - mix) - shift * 0.5)),
        ] as const;
      }
      if (blend < 0.5) {
        const k = blend * 2;
        return [78 + 10 * k, 134 - 8 * k, 128 + 20 * k] as const;
      }
      const k = (blend - 0.5) * 2;
      return [88 + 24 * k, 126 - 4 * k, 148 + 4 * k] as const;
    };

    const drawFrame = (nowMs: number) => {
      if (disposed || stripW <= 0 || stripH <= 0) return;
      lastDrawMs = nowMs;

      const dark = darkRef.current;
      const brandRgb = rgbRef.current;
      const tSec = reduced ? 1.5 : nowMs * 0.001;
      const waveT = reduced ? 1.5 : 1.5 + tSec * 0.34;
      const driftRows = reduced ? 0 : tSec * 0.55;

      ctx.clearRect(0, 0, stripW, stripH);

      // 1. Soft downward-drifting pixel aurora curtain in top ~29%
      for (let r = 0; r < rows; r++) {
        const py = r * CELL + 1;
        const yNorm = r / Math.max(1, rows);
        const sampledRow = r - driftRows;

        for (let c = 0; c < cols; c++) {
          const seed = hashCell(c, r);
          const xNorm = c / Math.max(1, cols);
          const waveA = Math.sin(
            xNorm * 4.2 - waveT * 0.85 + Math.sin(xNorm * 1.8 + waveT * 0.35) * 0.9,
          );
          const waveB = Math.sin(xNorm * 6.4 + waveT * 0.55 - sampledRow * 0.24);
          const curtainEdge = 0.44 + 0.22 * waveA + 0.12 * waveB;
          const verticalFade = Math.max(0, 1 - yNorm / Math.max(0.22, curtainEdge));
          if (verticalFade <= 0.02) continue;

          const shimmer = 0.74 + 0.26 * Math.sin(waveT * 1.6 + seed * 12.56 - sampledRow * 0.35);
          const raw = Math.pow(verticalFade, 1.55) * shimmer;
          const ditherThreshold = yNorm > 0.34 ? (seed - 0.1) * 0.44 : 0;

          if (raw <= ditherThreshold) continue;
          const aurora = Math.min(1, Math.ceil(raw * 5) / 5);
          if (aurora <= 0.01) continue;

          const colorBlend = 0.5 + 0.5 * Math.sin(xNorm * 3.1 + waveT * 0.5 + yNorm * 1.5);
          const [rCol, gCol, bCol] = resolveTone(dark, brandRgb, colorBlend);

          const alpha = brandRgb
            ? dark
              ? Math.min(0.28, aurora * 0.22)
              : Math.min(0.21, aurora * 0.16)
            : dark
              ? Math.min(0.25, aurora * 0.19)
              : Math.min(0.19, aurora * 0.15);

          ctx.fillStyle = `rgba(${Math.round(rCol)}, ${Math.round(gCol)}, ${Math.round(bCol)}, ${alpha.toFixed(3)})`;
          ctx.fillRect(c * CELL + 1, py, BOX, BOX);
        }
      }

      // 2. Crisp downward-flowing tech pixel streams (head + decaying pixel tail)
      const [baseR, baseG, baseB] = resolveTone(dark, brandRgb, 0.55);
      const headR = dark ? Math.min(255, Math.round(baseR + 72)) : Math.max(0, Math.round(baseR - 18));
      const headG = dark ? Math.min(255, Math.round(baseG + 72)) : Math.max(0, Math.round(baseG - 18));
      const headB = dark ? Math.min(255, Math.round(baseB + 72)) : Math.max(0, Math.round(baseB - 18));
      const tailR = Math.round(baseR);
      const tailG = Math.round(baseG);
      const tailB = Math.round(baseB);

      for (let i = 0; i < streams.length; i++) {
        const s = streams[i];
        const head = (tSec * s.speed + s.phase) % s.cycleLen;
        const startRow = Math.max(0, Math.floor(head - s.tailLen));
        const endRow = Math.min(rows - 1, Math.floor(head));
        if (endRow < 0 || startRow >= rows) continue;

        const px = s.col * CELL + 1;
        for (let r = startRow; r <= endRow; r++) {
          const dist = head - r;
          if (dist < 0 || dist > s.tailLen) continue;
          const yNorm = r / Math.max(1, rows - 1);
          const bottomFade = Math.max(0, 1 - Math.pow(yNorm, 1.75));
          if (bottomFade <= 0.03) continue;

          if (dist < 1.0) {
            const a = (dark ? 0.48 : 0.34) * (1 - dist * 0.22) * bottomFade;
            ctx.fillStyle = `rgba(${headR}, ${headG}, ${headB}, ${a.toFixed(3)})`;
          } else {
            const tailRatio = Math.max(0, 1 - dist / s.tailLen);
            const a = (dark ? 0.32 : 0.22) * Math.pow(tailRatio, 1.7) * bottomFade;
            if (a <= 0.015) continue;
            ctx.fillStyle = `rgba(${tailR}, ${tailG}, ${tailB}, ${a.toFixed(3)})`;
          }
          ctx.fillRect(px, r * CELL + 1, BOX, BOX);
        }
      }
    };

    const stopLoop = () => {
      if (raf !== 0) {
        window.cancelAnimationFrame(raf);
        raf = 0;
      }
    };

    const tick = (nowMs: number) => {
      raf = 0;
      if (disposed || document.hidden || pausedRef.current || darkRef.current || reduced) return;
      if (nowMs - lastDrawMs >= FRAME_INTERVAL_MS) {
        drawFrame(nowMs);
      }
      raf = window.requestAnimationFrame(tick);
    };

    const syncRunState = () => {
      if (disposed) return;
      // Pixel stream canvas is hidden (opacity-0) in dark mode / VR overlay: sleep at 0 FPS.
      const shouldAnimate = !document.hidden && !pausedRef.current && !darkRef.current && !reduced;
      if (shouldAnimate) {
        if (raf === 0) {
          raf = window.requestAnimationFrame(tick);
        }
      } else {
        stopLoop();
        if (darkRef.current && stripW > 0 && stripH > 0) {
          ctx.clearRect(0, 0, stripW, stripH);
        }
      }
    };

    drawOnceRef.current = drawFrame;
    syncRunStateRef.current = syncRunState;

    rebuildGeometry();
    if (!darkRef.current) {
      drawFrame(performance.now());
    }
    syncRunState();

    let resizeRaf = 0;
    const onResize = () => {
      if (resizeRaf !== 0) return;
      resizeRaf = window.requestAnimationFrame(() => {
        resizeRaf = 0;
        rebuildGeometry();
        drawFrame(performance.now());
      });
    };

    const onVisibilityChange = () => {
      setDocHidden(document.hidden);
      if (!document.hidden) {
        drawFrame(performance.now());
      }
      syncRunState();
    };

    const unsubMotion = subscribeReducedMotion((nextReduced) => {
      reduced = nextReduced;
      drawFrame(performance.now());
      syncRunState();
    });

    window.addEventListener('resize', onResize, { passive: true });
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      disposed = true;
      drawOnceRef.current = null;
      syncRunStateRef.current = null;
      stopLoop();
      if (resizeRaf !== 0) window.cancelAnimationFrame(resizeRaf);
      unsubMotion();
      window.removeEventListener('resize', onResize);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, []);

  const showPixelStream = !isDark;

  return (
    <div
      aria-hidden="true"
      className={`pointer-events-none fixed inset-0 z-0 overflow-hidden ${
        paused || docHidden ? 'xjb-bg-paused' : ''
      }`}
    >
      {showPixelStream && <div className="xjb-pixel-grid absolute inset-0" />}
      <div className="xjb-ambient-breath-top" style={{ opacity: 0.45 }} />
      <div className="xjb-ambient-breath-bottom" style={{ opacity: 0.32 }} />
      <canvas
        ref={canvasRef}
        className={`pointer-events-none absolute top-0 left-0 w-full transition-opacity duration-300 ${
          showPixelStream ? 'opacity-100' : 'opacity-0'
        }`}
      />
    </div>
  );
}

const SURFACE_SELECTOR = '.glass-card, .glass-dock';
const WELL_SELECTOR = '.glass-well';
const BUTTON_SELECTOR = '.xjb-btn-glow';

/**
 * Single Delegated Pointer Reveal Tracker (at most 3 getBoundingClientRect calls per frame).
 * Updates CSS variables --xjb-mx / --xjb-my and [data-xjb-glow="1"] on the currently
 * hovered card/dock, inner glass-well, and button so 1px themed edge highlights follow the cursor.
 */
export function PointerRevealTracker() {
  useEffect(() => {
    let raf = 0;
    let pendingX = 0;
    let pendingY = 0;
    let pendingTarget: EventTarget | null = null;
    let activeSurface: HTMLElement | null = null;
    let activeWell: HTMLElement | null = null;
    let activeButton: HTMLElement | null = null;
    let reduced = prefersReducedMotion();

    const clearEl = (el: HTMLElement | null) => {
      if (el && el.isConnected) {
        delete el.dataset.xjbGlow;
      }
    };

    const clearAll = () => {
      clearEl(activeSurface);
      clearEl(activeWell);
      clearEl(activeButton);
      activeSurface = null;
      activeWell = null;
      activeButton = null;
    };

    const updateTarget = (el: HTMLElement | null) => {
      if (!el) return;
      const r = el.getBoundingClientRect();
      el.style.setProperty('--xjb-mx', `${(pendingX - r.left).toFixed(1)}px`);
      el.style.setProperty('--xjb-my', `${(pendingY - r.top).toFixed(1)}px`);
      el.dataset.xjbGlow = '1';
    };

    const applyAtPoint = () => {
      raf = 0;
      if (reduced || document.hidden) {
        clearAll();
        return;
      }
      const node = pendingTarget instanceof Element ? pendingTarget : null;
      const nextSurface = (node?.closest(SURFACE_SELECTOR) as HTMLElement | null) ?? null;
      const nextWell = (node?.closest(WELL_SELECTOR) as HTMLElement | null) ?? null;
      const nextButton = (node?.closest(BUTTON_SELECTOR) as HTMLElement | null) ?? null;

      if (activeSurface && activeSurface !== nextSurface) clearEl(activeSurface);
      if (activeWell && activeWell !== nextWell) clearEl(activeWell);
      if (activeButton && activeButton !== nextButton) clearEl(activeButton);

      activeSurface = nextSurface;
      activeWell = nextWell;
      activeButton = nextButton;

      updateTarget(activeSurface);
      updateTarget(activeWell);
      updateTarget(activeButton);
    };

    const onPointerMove = (e: PointerEvent) => {
      if (reduced) return;
      pendingX = e.clientX;
      pendingY = e.clientY;
      pendingTarget = e.target;
      if (raf === 0) {
        raf = window.requestAnimationFrame(applyAtPoint);
      }
    };

    const onLeave = () => {
      if (raf !== 0) {
        window.cancelAnimationFrame(raf);
        raf = 0;
      }
      clearAll();
    };

    const unsubMotion = subscribeReducedMotion((nextReduced) => {
      reduced = nextReduced;
      if (reduced) clearAll();
    });

    window.addEventListener('pointermove', onPointerMove, { passive: true });
    document.documentElement.addEventListener('pointerleave', onLeave);
    window.addEventListener('blur', onLeave);

    return () => {
      if (raf !== 0) window.cancelAnimationFrame(raf);
      clearAll();
      unsubMotion();
      window.removeEventListener('pointermove', onPointerMove);
      document.documentElement.removeEventListener('pointerleave', onLeave);
      window.removeEventListener('blur', onLeave);
    };
  }, []);

  return null;
}

export function PixelClickSparks(_props: { isDark: boolean }) {
  return null;
}
