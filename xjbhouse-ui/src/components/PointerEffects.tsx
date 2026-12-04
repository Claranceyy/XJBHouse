import React, { useEffect, useRef } from 'react';

function hashCell(x: number, y: number): number {
  let n = Math.imul(x, 374761393) ^ Math.imul(y, 668265263);
  n = Math.imul(n ^ (n >>> 13), 1274126177);
  return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
}

/**
 * Pure Static Architectural Pixel-Block Backdrop (0 FPS / 0% Idle CPU & GPU)
 * Draws exactly once on mount, window resize, or theme switch.
 * Zero requestAnimationFrame loops and zero pointer/ripple listeners.
 */
export function PixelAuroraBackdrop({
  isDark,
}: {
  isDark: boolean;
  paused?: boolean;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const darkRef = useRef(isDark);
  darkRef.current = isDark;
  const drawRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    drawRef.current?.();
  }, [isDark]);

  useEffect(() => {
    const cvs = canvasRef.current;
    if (!cvs) return;
    const ctx = cvs.getContext('2d');
    if (!ctx) return;

    const CELL = 16;
    const GAP = 2;
    const BOX = CELL - GAP;
    const FIXED_T = 1.5;

    const drawStatic = () => {
      const dpr = window.devicePixelRatio || 1;
      const w = window.innerWidth;
      const h = window.innerHeight;
      if (w <= 0 || h <= 0) return;

      const targetW = Math.round(w * dpr);
      const targetH = Math.round(h * dpr);
      if (cvs.width !== targetW || cvs.height !== targetH) {
        cvs.width = targetW;
        cvs.height = targetH;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      const dark = darkRef.current;

      // 1. Solid architectural base
      ctx.fillStyle = dark ? '#0a0b0d' : '#eceef2';
      ctx.fillRect(0, 0, w, h);

      // 2. Fast repeating micro-grid pattern across viewport
      const tile = document.createElement('canvas');
      tile.width = Math.round(CELL * dpr);
      tile.height = Math.round(CELL * dpr);
      const tctx = tile.getContext('2d');
      if (tctx) {
        tctx.scale(dpr, dpr);
        tctx.fillStyle = dark ? 'rgba(255, 255, 255, 0.012)' : 'rgba(15, 23, 42, 0.022)';
        tctx.fillRect(1, 1, BOX, BOX);
        const pat = ctx.createPattern(tile, 'repeat');
        if (pat) {
          ctx.save();
          ctx.scale(1 / dpr, 1 / dpr);
          ctx.fillStyle = pat;
          ctx.fillRect(0, 0, targetW, targetH);
          ctx.restore();
        }
      }

      // 3. Static desaturated Nordic horizon in upper ~28% only
      const cols = Math.ceil(w / CELL) + 1;
      const auroraRows = Math.ceil((h * 0.28) / CELL);

      for (let r = 0; r < auroraRows; r++) {
        const py = r * CELL + 1;
        const yNorm = r / Math.max(1, auroraRows);

        for (let c = 0; c < cols; c++) {
          const seed = hashCell(c, r);
          const xNorm = c / Math.max(1, cols);
          const waveA = Math.sin(
            xNorm * 4.2 - FIXED_T * 1.15 + Math.sin(xNorm * 1.8 + FIXED_T * 0.45) * 0.9,
          );
          const waveB = Math.sin(xNorm * 6.8 + FIXED_T * 0.85 - yNorm * 2.2);
          const curtainEdge = 0.44 + 0.24 * waveA + 0.12 * waveB;
          const verticalFade = Math.max(0, 1 - yNorm / Math.max(0.2, curtainEdge));

          const shimmer = 0.76 + 0.24 * Math.sin(FIXED_T * 1.9 + seed * 12.56 + xNorm * 3.0);
          const raw = Math.pow(verticalFade, 1.55) * shimmer;
          const ditherThreshold = yNorm > 0.36 ? (seed - 0.12) * 0.46 : 0;

          if (raw <= ditherThreshold) continue;
          const aurora = Math.min(1, Math.ceil(raw * 5) / 5);
          if (aurora <= 0.01) continue;

          const colorBlend = 0.5 + 0.5 * Math.sin(xNorm * 3.1 + FIXED_T * 0.65 + yNorm * 1.5);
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

          const alpha = dark ? Math.min(0.28, aurora * 0.22) : Math.min(0.22, aurora * 0.18);
          const px = c * CELL + 1;
          ctx.fillStyle = `rgba(${Math.round(rCol)}, ${Math.round(gCol)}, ${Math.round(bCol)}, ${alpha.toFixed(3)})`;
          ctx.fillRect(px, py, BOX, BOX);
        }
      }
    };

    drawRef.current = drawStatic;
    drawStatic();

    let resizeRaf = 0;
    const onResize = () => {
      if (resizeRaf !== 0) return;
      resizeRaf = window.requestAnimationFrame(() => {
        resizeRaf = 0;
        drawStatic();
      });
    };

    window.addEventListener('resize', onResize, { passive: true });
    return () => {
      drawRef.current = null;
      if (resizeRaf !== 0) window.cancelAnimationFrame(resizeRaf);
      window.removeEventListener('resize', onResize);
    };
  }, []);

  return (
    <canvas
      ref={canvasRef}
      className="pointer-events-none fixed inset-0 z-0 h-screen w-screen"
    />
  );
}

export function PixelClickSparks(_props: { isDark: boolean }) {
  return null;
}
