import React, { useEffect, useRef } from 'react';
import { prefersReducedMotion, subscribeReducedMotion } from '../lib/motion';

interface PixelPulse {
  gx: number;
  gy: number;
  r: number;
  maxR: number;
  life: number;
}

function hashCell(x: number, y: number): number {
  let n = Math.imul(x, 374761393) ^ Math.imul(y, 668265263);
  n = Math.imul(n ^ (n >>> 13), 1274126177);
  return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
}

/**
 * Restrained Architectural Pixel-Block Top Aurora & Subtle Frosted Mouse Grid Reveal
 * - Top curtain: whisper-quiet desaturated boreal mist (slate-sage / arctic-steel / dusk-silver),
 *   occupying only the upper ~28% with gentle glacial drift.
 * - Pointer reveal: refined monochrome platinum/graphite tile illumination behind frosted glass.
 */
export function PixelAuroraBackdrop({
  isDark,
  paused = false,
}: {
  isDark: boolean;
  paused?: boolean;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const darkRef = useRef(isDark);
  const pausedRef = useRef(paused);
  const redrawStaticRef = useRef<(() => void) | null>(null);
  const syncPauseRef = useRef<(() => void) | null>(null);
  darkRef.current = isDark;
  pausedRef.current = paused;

  useEffect(() => {
    redrawStaticRef.current?.();
  }, [isDark]);

  useEffect(() => {
    syncPauseRef.current?.();
  }, [paused]);

  useEffect(() => {
    const cvs = canvasRef.current;
    if (!cvs) return;
    const ctx = cvs.getContext('2d');
    if (!ctx) return;

    const CELL = 16;
    const GAP = 2;
    const BOX = CELL - GAP;

    let cols = 0;
    let rows = 0;
    let energy = new Float32Array(0);
    let cellSeed = new Float32Array(0);

    const pulses: PixelPulse[] = [];
    let pointerX = -9999;
    let pointerY = -9999;
    let smoothX = -9999;
    let smoothY = -9999;
    let pointerActive = false;
    let reduced = prefersReducedMotion();
    let raf = 0;
    let hasDrawn = false;
    let lastDrawMs = 4000;

    const drawFrame = (nowMs: number) => {
      hasDrawn = true;
      lastDrawMs = nowMs;
      const w = window.innerWidth;
      const h = window.innerHeight;
      const dark = darkRef.current;
      // Slow, serene glacial drift (frozen at calm resting frame under reduced motion)
      const t = reduced ? 1.5 : nowMs * 0.00036;

      // Deep matte obsidian charcoal (dark) / quiet architectural alabaster (light)
      ctx.fillStyle = dark ? '#0a0b0d' : '#eceef2';
      ctx.fillRect(0, 0, w, h);

      // Subtle mouse-behind-glass pixel cluster illumination (disabled under reduced motion)
      if (!reduced && pointerActive) {
        smoothX += (pointerX - smoothX) * 0.28;
        smoothY += (pointerY - smoothY) * 0.28;
        const cgx = Math.floor(smoothX / CELL);
        const cgy = Math.floor(smoothY / CELL);
        const rad = 3;
        for (let dy = -rad; dy <= rad; dy++) {
          const r = cgy + dy;
          if (r < 0 || r >= rows) continue;
          for (let dx = -rad; dx <= rad; dx++) {
            const c = cgx + dx;
            if (c < 0 || c >= cols) continue;
            const dist = Math.hypot(dx, dy);
            if (dist > 2.8) continue;
            const idx = r * cols + c;
            const jitter = 0.78 + cellSeed[idx] * 0.28;
            const boost = Math.max(0, 1 - dist / 2.8) * jitter * 0.82;
            if (boost > energy[idx]) {
              energy[idx] = Math.min(0.85, boost);
            }
          }
        }
      }

      // Subtle monochrome click ripple on the pixel grid (disabled under reduced motion)
      if (!reduced) {
        for (let p = pulses.length - 1; p >= 0; p--) {
          const pl = pulses[p];
          pl.r += 0.26;
          pl.life -= 0.065;
          if (pl.life <= 0 || pl.r > pl.maxR) {
            pulses.splice(p, 1);
            continue;
          }
          const minR = Math.max(0, Math.floor(pl.gy - pl.r - 1));
          const maxR = Math.min(rows - 1, Math.ceil(pl.gy + pl.r + 1));
          const minC = Math.max(0, Math.floor(pl.gx - pl.r - 1));
          const maxC = Math.min(cols - 1, Math.ceil(pl.gx + pl.r + 1));
          for (let r = minR; r <= maxR; r++) {
            for (let c = minC; c <= maxC; c++) {
              const d = Math.abs(Math.hypot(c - pl.gx, r - pl.gy) - pl.r);
              if (d < 0.75) {
                const idx = r * cols + c;
                const v = (1 - d / 0.75) * pl.life * 0.45;
                if (v > energy[idx]) energy[idx] = v;
              }
            }
          }
        }
      }

      // Restrained top aurora horizon (~28% of viewport height)
      const auroraRows = Math.min(rows, Math.ceil((h * 0.28) / CELL));

      for (let r = 0; r < rows; r++) {
        const py = r * CELL + 1;
        const yNorm = r / Math.max(1, auroraRows);
        const inAuroraBand = r < auroraRows;

        for (let c = 0; c < cols; c++) {
          const idx = r * cols + c;
          const seed = cellSeed[idx];
          const px = c * CELL + 1;

          const m = reduced ? 0 : energy[idx];
          if (!reduced) {
            if (m > 0.008) {
              energy[idx] = m * 0.89;
            } else {
              energy[idx] = 0;
            }
          }

          let aurora = 0;
          let colorBlend = 0;
          if (inAuroraBand) {
            const xNorm = c / Math.max(1, cols);
            const waveA = Math.sin(xNorm * 4.2 - t * 1.15 + Math.sin(xNorm * 1.8 + t * 0.45) * 0.9);
            const waveB = Math.sin(xNorm * 6.8 + t * 0.85 - yNorm * 2.2);
            const curtainEdge = 0.44 + 0.24 * waveA + 0.12 * waveB;
            const verticalFade = Math.max(0, 1 - yNorm / Math.max(0.2, curtainEdge));

            const shimmer = 0.76 + 0.24 * Math.sin(t * 1.9 + seed * 12.56 + xNorm * 3.0);
            const raw = Math.pow(verticalFade, 1.55) * shimmer;

            const ditherThreshold = yNorm > 0.36 ? (seed - 0.12) * 0.46 : 0;
            if (raw > ditherThreshold) {
              // Subtle 5-step quantized pixel luminance
              aurora = Math.min(1, Math.ceil(raw * 5) / 5);
              colorBlend = 0.5 + 0.5 * Math.sin(xNorm * 3.1 + t * 0.65 + yNorm * 1.5);
            }
          }

          // Barely-there architectural micro-grid cell at rest
          if (aurora <= 0.01 && m <= 0.01) {
            ctx.fillStyle = dark ? 'rgba(255, 255, 255, 0.012)' : 'rgba(15, 23, 42, 0.022)';
            ctx.fillRect(px, py, BOX, BOX);
            continue;
          }

          // Whisper-muted Nordic Slate palette:
          // Mist Sage (78, 134, 128) <-> Glacial Slate (88, 126, 148) <-> Arctic Silver-Blue (112, 122, 152)
          let rCol: number;
          let gCol: number;
          let bCol: number;
          if (colorBlend < 0.5) {
            const k = colorBlend * 2;
            rCol = 78 + (88 - 78) * k;
            gCol = 134 + (126 - 134) * k;
            bCol = 128 + (148 - 128) * k;
          } else {
            const k = (colorBlend - 0.5) * 2;
            rCol = 88 + (112 - 88) * k;
            gCol = 126 + (122 - 126) * k;
            bCol = 148 + (152 - 148) * k;
          }

          // Mouse-lit pixels shift cleanly toward frosted monochrome platinum / obsidian ink
          if (m > 0.01) {
            const mMix = Math.min(1, m * 1.25);
            const targetR = dark ? 216 : 39;
            const targetG = dark ? 224 : 44;
            const targetB = dark ? 232 : 54;
            rCol = rCol * (1 - mMix) + targetR * mMix;
            gCol = gCol * (1 - mMix) + targetG * mMix;
            bCol = bCol * (1 - mMix) + targetB * mMix;
          }

          // Highly restrained luminance ceiling so UI chrome stays effortlessly readable & refined
          const alpha = dark
            ? Math.min(0.32, aurora * 0.24 + m * 0.24)
            : Math.min(0.26, aurora * 0.20 + m * 0.16);

          ctx.fillStyle = `rgba(${Math.round(rCol)}, ${Math.round(gCol)}, ${Math.round(bCol)}, ${alpha.toFixed(3)})`;
          ctx.beginPath();
          ctx.roundRect(px, py, BOX, BOX, 2);
          ctx.fill();
        }
      }
    };

    const isPaused = () => pausedRef.current || document.hidden;

    const renderLoop = (nowMs: number) => {
      raf = 0;
      if (isPaused()) return;
      drawFrame(nowMs);
      if (!reduced && !isPaused()) {
        raf = window.requestAnimationFrame(renderLoop);
      }
    };

    const syncLoop = () => {
      window.cancelAnimationFrame(raf);
      raf = 0;
      if (reduced) {
        energy.fill(0);
        pulses.length = 0;
        if (!document.hidden) {
          drawFrame(4000);
        }
      } else if (isPaused()) {
        // Freeze on last rendered frame behind dimmed modals or minimized window (0% GPU/CPU)
        if (!hasDrawn && !document.hidden) {
          drawFrame(lastDrawMs);
        }
      } else {
        raf = window.requestAnimationFrame(renderLoop);
      }
    };

    const syncMotionMode = (nextReduced: boolean) => {
      reduced = nextReduced;
      syncLoop();
    };

    const resize = () => {
      const dpr = window.devicePixelRatio || 1;
      const w = window.innerWidth;
      const h = window.innerHeight;
      if (w <= 0 || h <= 0) return;
      cvs.width = Math.round(w * dpr);
      cvs.height = Math.round(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      cols = Math.ceil(w / CELL) + 1;
      rows = Math.ceil(h / CELL) + 1;
      energy = new Float32Array(cols * rows);
      cellSeed = new Float32Array(cols * rows);
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          cellSeed[r * cols + c] = hashCell(c, r);
        }
      }
      if (!document.hidden && (reduced || pausedRef.current)) {
        drawFrame(reduced ? 4000 : lastDrawMs);
      }
    };

    redrawStaticRef.current = () => {
      if (document.hidden) return;
      if (reduced) {
        drawFrame(4000);
      } else if (pausedRef.current) {
        drawFrame(lastDrawMs);
      }
    };
    syncPauseRef.current = syncLoop;

    resize();
    window.addEventListener('resize', resize);
    document.addEventListener('visibilitychange', syncLoop);

    const onMove = (e: PointerEvent) => {
      if (reduced || isPaused()) return;
      pointerX = e.clientX;
      pointerY = e.clientY;
      if (!pointerActive) {
        smoothX = pointerX;
        smoothY = pointerY;
        pointerActive = true;
      }
    };

    const onLeave = () => {
      pointerActive = false;
    };

    const onDown = (e: PointerEvent) => {
      if (reduced || isPaused()) return;
      const gx = e.clientX / CELL;
      const gy = e.clientY / CELL;
      pulses.push({ gx, gy, r: 0.5, maxR: 4.2, life: 1.0 });
      if (pulses.length > 4) pulses.shift();
    };

    window.addEventListener('pointermove', onMove, { passive: true });
    window.addEventListener('pointerleave', onLeave, { passive: true });
    window.addEventListener('pointerdown', onDown, { passive: true });

    const unsubReduced = subscribeReducedMotion(syncMotionMode);
    syncMotionMode(reduced);

    return () => {
      redrawStaticRef.current = null;
      syncPauseRef.current = null;
      unsubReduced();
      window.cancelAnimationFrame(raf);
      window.removeEventListener('resize', resize);
      document.removeEventListener('visibilitychange', syncLoop);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerleave', onLeave);
      window.removeEventListener('pointerdown', onDown);
    };
  }, []);

  return (
    <canvas
      ref={canvasRef}
      className="pointer-events-none fixed inset-0 z-0 h-screen w-screen"
    />
  );
}

/**
 * Click fireworks intentionally retired for a calmer, studio-grade aesthetic.
 * Kept as a zero-overhead no-op export for API stability.
 */
export function PixelClickSparks(_props: { isDark: boolean }) {
  return null;
}
