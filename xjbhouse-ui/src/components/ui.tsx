import { tr } from '../i18n';
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  Dialog,
  DialogBackdrop,
  DialogPanel,
  DialogTitle,
  Field,
  Label,
  Listbox,
  ListboxButton,
  ListboxOption,
  ListboxOptions,
  Switch,
  Tab,
  TabGroup,
  TabList,
} from '@headlessui/react';
import { ControlHelp } from './ControlHelp';
import { CheckIcon, ChevronUpDownIcon } from '@heroicons/react/20/solid';
import {
  EASE_MORPH,
  EASE_SHIFT,
  MOTION_DURATIONS,
  STAGGER_MS,
  animateSlidingPill,
  getMotionDuration,
  prefersReducedMotion,
  restoreFocusSafely,
  saveActiveFocus,
  snapSlidingPill,
} from '../lib/motion';

/* ---- Pixelated Tri-Beacon Optical Prism Brand Mark (Mathematically Rasterized from xjbhouse.svg) ---- */
interface PixelCell {
  x: number;
  y: number;
  fill: string;
  opacity?: number;
}

const PIXEL_LOGO_GRID = 26;
const PIXEL_LOGO_VIEWBOX = 60;
const PIXEL_LOGO_CELL = PIXEL_LOGO_VIEWBOX / PIXEL_LOGO_GRID;

const PIXEL_LOGO_CELLS: ReadonlyArray<PixelCell> = (() => {
  const ptInPoly = (x: number, y: number, poly: ReadonlyArray<readonly [number, number]>) => {
    let inside = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const [xi, yi] = poly[i];
      const [xj, yj] = poly[j];
      const hit = yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi;
      if (hit) inside = !inside;
    }
    return inside;
  };

  const rotPt = (x: number, y: number, deg: number): readonly [number, number] => {
    const rad = (deg * Math.PI) / 180;
    const dx = x - 64;
    const dy = y - 64;
    const c = Math.cos(rad);
    const s = Math.sin(rad);
    return [64 + dx * c - dy * s, 64 + dx * s + dy * c];
  };

  // Exact diamond facet geometry from images/xjbhouse.svg with clean 1px inter-facet seams
  const baseFacet: ReadonlyArray<readonly [number, number]> = [
    [64, 71.8],
    [94.2, 88.8],
    [94.2, 91.5],
    [64, 108.5],
    [33.8, 91.5],
    [33.8, 88.8],
  ];

  const facets = [
    { poly: baseFacet.map(([x, y]) => rotPt(x, y, 0)), shades: ['#6EE7B7', '#34D399', '#059669'] },
    { poly: baseFacet.map(([x, y]) => rotPt(x, y, 120)), shades: ['#7DD3FC', '#38BDF8', '#0284C7'] },
    { poly: baseFacet.map(([x, y]) => rotPt(x, y, 240)), shades: ['#FDE68A', '#FBBF24', '#D97706'] },
  ];

  const N = PIXEL_LOGO_GRID;
  const grid: Array<Array<string | null>> = Array.from({ length: N }, () => Array(N).fill(null));

  for (let gy = 0; gy < N; gy++) {
    for (let gx = 0; gx < N; gx++) {
      const sx = 14 + ((gx + 0.5) / N) * 100;
      const sy = 14 + ((gy + 0.5) / N) * 100;
      const dist = Math.hypot(sx - 64, sy - 64);

      if (dist <= 3.6) {
        grid[gy][gx] = 'var(--xjb-accent)';
        continue;
      }
      if (dist <= 7.4) {
        grid[gy][gx] = '#FFFFFF';
        continue;
      }

      for (const f of facets) {
        if (ptInPoly(sx, sy, f.poly)) {
          const t = (sy - 20) / 88;
          const idx = t < 0.36 ? 0 : t < 0.68 ? 1 : 2;
          grid[gy][gx] = f.shades[idx];
          break;
        }
      }
    }
  }

  const outline: Array<Array<boolean>> = Array.from({ length: N }, () => Array(N).fill(false));
  const dirs: ReadonlyArray<readonly [number, number]> = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ];

  for (let gy = 0; gy < N; gy++) {
    for (let gx = 0; gx < N; gx++) {
      if (grid[gy][gx]) continue;
      for (const [dx, dy] of dirs) {
        const nx = gx + dx;
        const ny = gy + dy;
        if (nx >= 0 && nx < N && ny >= 0 && ny < N && grid[ny][nx]) {
          outline[gy][gx] = true;
          break;
        }
      }
    }
  }

  const cells: PixelCell[] = [];
  for (let gy = 0; gy < N; gy++) {
    for (let gx = 0; gx < N; gx++) {
      const fill = grid[gy][gx] || (outline[gy][gx] ? '#070B16' : null);
      if (!fill) continue;
      cells.push({ x: gx * PIXEL_LOGO_CELL, y: gy * PIXEL_LOGO_CELL, fill });
    }
  }

  // Two subtle detached pixel glints at top-right corner
  cells.push({ x: 23 * PIXEL_LOGO_CELL, y: 1 * PIXEL_LOGO_CELL, fill: 'var(--xjb-accent)', opacity: 0.88 });
  cells.push({ x: 24 * PIXEL_LOGO_CELL, y: 3 * PIXEL_LOGO_CELL, fill: '#FDE68A', opacity: 0.85 });

  return cells;
})();

export function PixelBrandMark({ className = 'size-5' }: { className?: string }) {
  const size = PIXEL_LOGO_CELL + 0.08;
  return (
    <svg
      viewBox={`0 0 ${PIXEL_LOGO_VIEWBOX} ${PIXEL_LOGO_VIEWBOX}`}
      fill="none"
      shapeRendering="crispEdges"
      className={className}
      aria-hidden="true"
    >
      {PIXEL_LOGO_CELLS.map((cell, idx) => (
        <rect
          key={idx}
          x={cell.x}
          y={cell.y}
          width={size}
          height={size}
          fill={cell.fill}
          opacity={cell.opacity}
        />
      ))}
    </svg>
  );
}

/* ---- Architectural Matte Surface Card (Zero Pointer-Move Reflow) ---- */
export function HCard({
  children,
  className = '',
}: {
  children: React.ReactNode;
  className?: string;
}) {
  return <div className={`glass-card rounded-2xl ${className}`}>{children}</div>;
}

/* ---- Compact Studio Beta Micro-Badge ---- */
export function HBetaBadge({ className = '' }: { className?: string }) {
  return (
    <span
      className={`inline-flex items-center rounded-md bg-amber-500/12 px-1.5 py-0.5 font-mono text-[10px] leading-none font-bold tracking-wider uppercase text-amber-800 ring-1 ring-inset ring-amber-600/25 dark:bg-amber-400/14 dark:text-amber-300 dark:ring-amber-300/25 ${className}`}
    >
      Beta
    </span>
  );
}

/* ---- Whisper-Restrained Studio Status Badges (Neutral Surface + Semantic / HMD Accent) ---- */
export type BadgeTone = 'zinc' | 'sky' | 'emerald' | 'amber' | 'rose' | 'indigo' | 'accent';

const BADGE_STYLES: Record<BadgeTone, string> = {
  zinc: 'bg-zinc-900/[0.045] text-zinc-600 ring-zinc-900/10 dark:bg-white/[0.05] dark:text-zinc-300 dark:ring-white/10',
  sky: 'bg-sky-500/[0.09] text-sky-800 ring-sky-600/20 dark:bg-sky-400/[0.11] dark:text-sky-200 dark:ring-sky-400/25',
  emerald:
    'bg-emerald-500/[0.09] text-emerald-800 ring-emerald-600/22 dark:bg-emerald-500/[0.13] dark:text-emerald-300 dark:ring-emerald-400/28',
  amber:
    'bg-amber-500/[0.09] text-amber-800 ring-amber-600/20 dark:bg-amber-400/[0.11] dark:text-amber-200/95 dark:ring-amber-300/25',
  rose: 'bg-rose-500/[0.08] text-rose-800 ring-rose-600/20 dark:bg-rose-400/[0.11] dark:text-rose-300/95 dark:ring-rose-300/25',
  indigo:
    'bg-indigo-500/[0.09] text-indigo-800 ring-indigo-600/20 dark:bg-indigo-400/[0.11] dark:text-indigo-200 dark:ring-indigo-300/25',
  accent: 'xjb-accent-chip ring-0',
};

const DOT_STYLES: Record<BadgeTone, string> = {
  zinc: 'bg-zinc-400 dark:bg-zinc-500',
  sky: 'bg-sky-500 dark:bg-sky-400',
  emerald: 'bg-emerald-600/90 dark:bg-emerald-400',
  amber: 'bg-amber-600/90 dark:bg-amber-300',
  rose: 'bg-rose-600/90 dark:bg-rose-400',
  indigo: 'bg-indigo-500 dark:bg-indigo-400',
  accent: 'bg-current',
};

export function HBadge({
  children,
  tone = 'zinc',
  dot = false,
  title,
  onClick,
  className = '',
}: {
  children: React.ReactNode;
  tone?: BadgeTone;
  dot?: boolean;
  title?: string;
  onClick?: () => void;
  className?: string;
}) {
  const Comp = onClick ? 'button' : 'span';
  return (
    <Comp
      type={onClick ? 'button' : undefined}
      title={tr(title)}
      onClick={onClick}
      className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium ring-1 ring-inset transition-colors ${
        BADGE_STYLES[tone]
      } ${onClick ? 'cursor-pointer hover:bg-zinc-900/[0.08] dark:hover:bg-white/[0.09]' : ''} ${className}`}
    >
      {dot && <span className={`size-1.5 rounded-full ${DOT_STYLES[tone]}`} />}
      {tr(children)}
    </Comp>
  );
}

/* ---- Precision Monochrome Hardware Buttons ---- */
export type ButtonVariant = 'primary' | 'secondary' | 'soft' | 'amber' | 'danger' | 'ghost';

const BUTTON_VARIANTS: Record<ButtonVariant, string> = {
  primary: 'xjb-btn-primary font-semibold',
  secondary:
    'bg-white/75 hover:bg-white text-zinc-800 font-medium ring-1 ring-inset ring-zinc-900/10 dark:bg-white/[0.055] dark:hover:bg-white/[0.10] dark:text-zinc-100 dark:ring-white/10',
  soft:
    'bg-zinc-900/[0.08] hover:bg-zinc-900/[0.13] text-zinc-900 font-semibold ring-1 ring-inset ring-zinc-900/12 dark:bg-white/[0.10] dark:hover:bg-white/[0.15] dark:text-zinc-100 dark:ring-white/14',
  amber:
    'bg-amber-500/14 hover:bg-amber-500/20 text-amber-900 font-semibold ring-1 ring-inset ring-amber-600/25 dark:bg-amber-400/14 dark:hover:bg-amber-400/20 dark:text-amber-200 dark:ring-amber-300/25',
  danger:
    'bg-rose-500/[0.07] hover:bg-rose-500/[0.14] text-rose-700 font-medium ring-1 ring-inset ring-rose-500/20 dark:bg-rose-500/[0.10] dark:hover:bg-rose-500/[0.18] dark:text-rose-300/90 dark:ring-rose-400/22',
  ghost:
    'bg-transparent hover:bg-zinc-900/[0.05] text-zinc-600 hover:text-zinc-950 font-medium dark:hover:bg-white/[0.07] dark:text-zinc-400 dark:hover:text-white',
};

export function HButton({
  children,
  variant = 'secondary',
  size = 'md',
  disabled = false,
  onClick,
  className = '',
  title,
}: {
  children: React.ReactNode;
  variant?: ButtonVariant;
  size?: 'xs' | 'sm' | 'md';
  disabled?: boolean;
  onClick?: (e: React.MouseEvent<HTMLButtonElement>) => void;
  className?: string;
  title?: string;
}) {
  const sizeCls =
    size === 'xs'
      ? 'px-2.5 py-1 text-xs rounded-lg gap-1'
      : size === 'sm'
        ? 'px-3 py-1.5 text-xs rounded-lg gap-1.5'
        : 'px-4 py-2 text-xs rounded-xl gap-2';

  return (
    <button
      type="button"
      title={tr(title)}
      disabled={disabled}
      onClick={onClick}
      className={`xjb-btn-glow inline-flex items-center justify-center transition-colors duration-150 cursor-pointer active:opacity-85 disabled:opacity-35 disabled:pointer-events-none ${sizeCls} ${BUTTON_VARIANTS[variant]} ${className}`}
    >
      {tr(children)}
    </button>
  );
}

/* ---- Machined Spectral Precision Switch ---- */
export function HSwitch({
  checked,
  ariaLabel,
  labelledBy,
  onChange,
  disabled = false,
}: {
  checked: boolean;
  ariaLabel?: string;
  labelledBy?: string;
  onChange: (val: boolean) => void;
  disabled?: boolean;
} & ({ ariaLabel: string } | { labelledBy: string })) {
  return (
    <Switch
      aria-label={tr(ariaLabel)}
      aria-labelledby={labelledBy}
      checked={checked}
      onChange={onChange}
      disabled={disabled}
      className="xjb-switch group relative inline-flex h-5 w-9.5 shrink-0 cursor-pointer items-center rounded-full border border-zinc-900/12 bg-zinc-900/14 p-0.5 transition-all duration-200 focus:outline-none dark:border-white/14 dark:bg-white/[0.08] data-disabled:opacity-35 data-disabled:cursor-not-allowed"
    >
      <span
        aria-hidden="true"
        className="xjb-switch-thumb pointer-events-none inline-block size-3.5 translate-x-0 rounded-full bg-white shadow-xs transition-all duration-200 ease-out group-data-checked:translate-x-[18px] dark:bg-zinc-400"
      />
    </Switch>
  );
}

export function HSwitchRow({
  label,
  help,
  badge,
  checked,
  onChange,
  accent = false,
  disabled = false,
}: {
  label: string;
  help: string;
  badge?: React.ReactNode;
  checked: boolean;
  onChange: (val: boolean) => void;
  accent?: boolean;
  disabled?: boolean;
}) {
  const labelId = React.useId();
  return (
    <Field as="div" className="flex items-center justify-between gap-3 py-1">
      <span
        className={`inline-flex items-center gap-1.5 text-[13px] ${
          accent
            ? 'xjb-accent-label font-bold'
            : 'font-medium text-zinc-700 dark:text-zinc-200'
        }`}
      >
        <Label id={labelId} className={disabled ? 'opacity-55' : undefined}>{tr(label)}</Label>
        <ControlHelp label={label} text={help} />
        {tr(badge)}
      </span>
      <HSwitch labelledBy={labelId} checked={checked} onChange={onChange} disabled={disabled} />
    </Field>
  );
}

/* ---- Opaque Monochrome Headless UI Listbox with Anchor-Corner Morph & Floating Highlight ---- */
export interface SelectOption<T extends string | number> {
  value: T;
  label: string;
  sublabel?: string;
}

function HSelectInner<T extends string | number>({
  open,
  options,
  current,
  placeholder,
  className,
}: {
  open: boolean;
  options: SelectOption<T>[];
  current: SelectOption<T> | undefined;
  placeholder: string;
  className: string;
}) {
  const [rendered, setRendered] = useState(false);
  const [optionsEl, setOptionsEl] = useState<HTMLElement | null>(null);
  const [innerEl, setInnerEl] = useState<HTMLDivElement | null>(null);

  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const innerElRef = useRef<HTMLDivElement | null>(null);
  innerElRef.current = innerEl;
  const highlightRef = useRef<HTMLDivElement | null>(null);

  const openRef = useRef(open);
  openRef.current = open;

  const phaseRef = useRef<'closed' | 'pending-raf' | 'open' | 'closing'>('closed');
  const openRafRef = useRef<number | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const openedAboveRef = useRef<boolean>(false);
  const menuAnimRef = useRef<Animation | null>(null);
  const itemAnimsRef = useRef<Animation[]>([]);
  const itemAnimMapRef = useRef<Map<HTMLElement, Animation>>(new Map());
  const highlightAnimRef = useRef<Animation | null>(null);
  const highlightVisibleRef = useRef<boolean>(false);
  const highlightYRef = useRef<number>(0);
  const lastFocusedElRef = useRef<HTMLElement | null>(null);

  // Mount portal synchronously before paint when opening (no setState during render)
  useLayoutEffect(() => {
    if (open && !rendered) {
      setRendered(true);
    }
  }, [open, rendered]);

  const cancelItemAnims = useCallback(() => {
    for (const anim of itemAnimsRef.current) {
      anim.cancel();
    }
    itemAnimsRef.current = [];
    itemAnimMapRef.current.clear();
  }, []);

  const cancelAllAnims = useCallback(() => {
    if (openRafRef.current !== null) {
      cancelAnimationFrame(openRafRef.current);
      openRafRef.current = null;
    }
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    const menuAnim = menuAnimRef.current;
    menuAnimRef.current = null;
    menuAnim?.cancel();

    const highlightAnim = highlightAnimRef.current;
    highlightAnimRef.current = null;
    highlightAnim?.cancel();

    cancelItemAnims();
  }, [cancelItemAnims]);

  useEffect(() => {
    return () => {
      cancelAllAnims();
      phaseRef.current = 'closed';
    };
  }, [cancelAllAnims]);

  const syncHighlight = useCallback((isInitial: boolean) => {
    const currentInnerEl = innerElRef.current;
    const pillEl = highlightRef.current;
    if (!currentInnerEl || !pillEl) return;

    const focusedEl = currentInnerEl.querySelector<HTMLElement>('[role="option"][data-focus]');

    if (!focusedEl) {
      if (highlightVisibleRef.current) {
        const prev = highlightAnimRef.current;
        highlightAnimRef.current = null;
        prev?.cancel();
        const anim = pillEl.animate([{ opacity: 1 }, { opacity: 0 }], {
          duration: getMotionDuration(110, 80),
          easing: 'ease-out',
          fill: 'forwards',
        });
        anim.onfinish = () => {
          if (highlightAnimRef.current === anim) {
            pillEl.style.opacity = '0';
            highlightAnimRef.current = null;
          }
        };
        highlightAnimRef.current = anim;
        highlightVisibleRef.current = false;
        lastFocusedElRef.current = null;
      }
      return;
    }

    if (!isInitial && focusedEl === lastFocusedElRef.current && highlightVisibleRef.current) {
      return;
    }

    const targetY = focusedEl.offsetTop;
    const targetH = focusedEl.offsetHeight;
    if (targetH <= 0) return;

    if (!highlightVisibleRef.current || isInitial) {
      const prev = highlightAnimRef.current;
      highlightAnimRef.current = null;
      prev?.cancel();
      pillEl.style.height = `${targetH}px`;
      pillEl.style.transform = `translate3d(0, ${targetY}px, 0)`;
      pillEl.style.opacity = '1';
      highlightYRef.current = targetY;
      highlightVisibleRef.current = true;
      lastFocusedElRef.current = focusedEl;

      if (!isInitial) {
        highlightAnimRef.current = pillEl.animate([{ opacity: 0 }, { opacity: 1 }], {
          duration: getMotionDuration(110, 80),
          easing: 'ease-out',
        });
      }
      return;
    }

    // If user rapidly focuses an option still in stagger delay, reveal it immediately
    const pendingItemAnim = itemAnimMapRef.current.get(focusedEl);
    if (pendingItemAnim && pendingItemAnim.playState === 'running') {
      pendingItemAnim.finish();
    }

    // Capture live unscaled local translateY before canceling running highlight glide
    let fromY = highlightYRef.current;
    const computedTransform = getComputedStyle(pillEl).transform;
    if (computedTransform && computedTransform !== 'none') {
      try {
        fromY = new DOMMatrixReadOnly(computedTransform).m42;
      } catch {
        // Fallback to stored Y
      }
    }

    const prev = highlightAnimRef.current;
    highlightAnimRef.current = null;
    prev?.cancel();

    pillEl.style.height = `${targetH}px`;
    pillEl.style.transform = `translate3d(0, ${targetY}px, 0)`;
    pillEl.style.opacity = '1';
    highlightYRef.current = targetY;
    lastFocusedElRef.current = focusedEl;

    if (prefersReducedMotion()) {
      highlightAnimRef.current = pillEl.animate([{ opacity: 0.55 }, { opacity: 1 }], {
        duration: getMotionDuration(MOTION_DURATIONS.highlight.desktop, MOTION_DURATIONS.highlight.keyboard),
        easing: 'ease-out',
      });
      return;
    }

    if (Math.abs(targetY - fromY) >= 0.5) {
      const anim = pillEl.animate(
        [
          { transform: `translate3d(0, ${fromY}px, 0)` },
          { transform: `translate3d(0, ${targetY}px, 0)` },
        ],
        {
          duration: getMotionDuration(
            MOTION_DURATIONS.highlight.desktop,
            MOTION_DURATIONS.highlight.keyboard,
          ),
          easing: EASE_SHIFT,
        },
      );
      anim.onfinish = () => {
        if (highlightAnimRef.current === anim) {
          highlightAnimRef.current = null;
        }
      };
      highlightAnimRef.current = anim;
    }
  }, []);

  // Observe data-focus mutations & static resize snapping inside mounted options list
  useEffect(() => {
    if (!rendered) {
      phaseRef.current = 'closed';
      highlightVisibleRef.current = false;
      lastFocusedElRef.current = null;
      itemAnimMapRef.current.clear();
      return;
    }
    if (!innerEl) return;

    const mo = new MutationObserver(() => {
      if (!openRef.current) return;
      syncHighlight(false);
    });
    mo.observe(innerEl, {
      subtree: true,
      attributes: true,
      attributeFilter: ['data-focus'],
    });

    let lastW = innerEl.offsetWidth;
    let lastH = innerEl.offsetHeight;
    const ro = new ResizeObserver(() => {
      const w = innerEl.offsetWidth;
      const h = innerEl.offsetHeight;
      if (w === lastW && h === lastH) return;
      lastW = w;
      lastH = h;
      const pillEl = highlightRef.current;
      const focusedEl =
        lastFocusedElRef.current && lastFocusedElRef.current.isConnected
          ? lastFocusedElRef.current
          : innerEl.querySelector<HTMLElement>('[role="option"][data-focus]');
      if (!pillEl || !focusedEl || !highlightVisibleRef.current) return;
      const prev = highlightAnimRef.current;
      highlightAnimRef.current = null;
      prev?.cancel();
      const y = focusedEl.offsetTop;
      const fh = focusedEl.offsetHeight;
      if (fh > 0) {
        pillEl.style.height = `${fh}px`;
        pillEl.style.transform = `translate3d(0, ${y}px, 0)`;
        highlightYRef.current = y;
      }
    });
    ro.observe(innerEl);

    return () => {
      mo.disconnect();
      ro.disconnect();
    };
  }, [rendered, innerEl, syncHighlight]);

  // Open / close WAAPI lifecycle with mid-flight interruption, Portal-safe state refs, and close failsafe
  useLayoutEffect(() => {
    if (!rendered) {
      phaseRef.current = 'closed';
      return;
    }

    if (!open) {
      // Already closing: let running animation/timer finish unless DOM disappeared
      if (phaseRef.current === 'closing') {
        if (!optionsEl || !innerEl) {
          cancelAllAnims();
          phaseRef.current = 'closed';
          setRendered(false);
        }
        return;
      }

      // Closed before open rAF ran, before Portal mounted, or from any non-open state: unmount immediately
      if (
        phaseRef.current === 'pending-raf' ||
        phaseRef.current !== 'open' ||
        !optionsEl ||
        !innerEl
      ) {
        cancelAllAnims();
        phaseRef.current = 'closed';
        setRendered(false);
        return;
      }

      phaseRef.current = 'closing';

      // Capture live visual state before canceling in-flight open animation
      const cs = getComputedStyle(optionsEl);
      const liveTransform =
        cs.transform && cs.transform !== 'none'
          ? cs.transform
          : 'translate3d(0, 0, 0) scale(1, 1)';
      const parsedOpacity = parseFloat(cs.opacity);
      const liveOpacity = Number.isFinite(parsedOpacity) ? parsedOpacity : 1;

      cancelAllAnims();

      // Ensure focus returns to ListboxButton if left inside closing menu or dropped to body
      const active = document.activeElement;
      if (active === document.body || (active && optionsEl.contains(active))) {
        restoreFocusSafely(buttonRef.current);
      }

      const closeMs = getMotionDuration(
        MOTION_DURATIONS.menuClose.desktop,
        MOTION_DURATIONS.menuClose.keyboard,
      );
      const reduced = prefersReducedMotion();
      const dy = openedAboveRef.current ? 6 : -6;

      const closeAnim = optionsEl.animate(
        reduced
          ? [{ opacity: liveOpacity }, { opacity: 0 }]
          : [
              { opacity: liveOpacity, transform: liveTransform },
              { opacity: 0, transform: `translate3d(0, ${dy}px, 0) scale(0.95, 0.88)` },
            ],
        {
          duration: closeMs,
          easing: reduced ? 'ease-out' : EASE_MORPH,
          fill: 'forwards',
        },
      );
      menuAnimRef.current = closeAnim;

      let settled = false;
      const finishClose = () => {
        if (settled || phaseRef.current !== 'closing' || menuAnimRef.current !== closeAnim) {
          return;
        }
        settled = true;
        optionsEl.style.opacity = '0';
        cancelAllAnims();
        phaseRef.current = 'closed';
        setRendered(false);
      };
      closeAnim.onfinish = finishClose;
      closeAnim.oncancel = finishClose;
      closeTimerRef.current = window.setTimeout(finishClose, closeMs + 120);
      return;
    }

    if (!optionsEl || !innerEl) return;

    // Mid-close reopen interruption: pick up smoothly from live frame
    if (phaseRef.current === 'closing') {
      const cs = getComputedStyle(optionsEl);
      const liveTransform =
        cs.transform && cs.transform !== 'none'
          ? cs.transform
          : 'translate3d(0, 0, 0) scale(1, 1)';
      const parsedOpacity = parseFloat(cs.opacity);
      const liveOpacity = Number.isFinite(parsedOpacity) ? parsedOpacity : 0;

      cancelAllAnims();

      phaseRef.current = 'open';
      optionsEl.style.opacity = '1';
      optionsEl.style.transform = '';
      syncHighlight(true);

      const openMs = getMotionDuration(
        MOTION_DURATIONS.menuOpen.desktop,
        MOTION_DURATIONS.menuOpen.keyboard,
      );
      const reduced = prefersReducedMotion();
      const anim = optionsEl.animate(
        reduced
          ? [{ opacity: liveOpacity }, { opacity: 1 }]
          : [
              { opacity: liveOpacity, transform: liveTransform },
              { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1, 1)' },
            ],
        { duration: openMs, easing: reduced ? 'ease-out' : EASE_MORPH },
      );
      anim.onfinish = () => {
        if (menuAnimRef.current === anim) menuAnimRef.current = null;
      };
      menuAnimRef.current = anim;
      return;
    }

    if (phaseRef.current === 'open' || phaseRef.current === 'pending-raf') {
      return;
    }

    // Fresh open: hide before paint until Floating UI commits anchored coordinates
    phaseRef.current = 'pending-raf';
    optionsEl.style.opacity = '0';
    optionsEl.style.transform = '';

    let attempt = 0;
    const runOpenAnimation = () => {
      openRafRef.current = null;
      if (!openRef.current || !optionsEl.isConnected) return;

      const buttonRect = buttonRef.current?.getBoundingClientRect() ?? null;
      const optionsRect = optionsEl.getBoundingClientRect();

      // Wait one extra frame if Floating UI hasn't flushed position past (0, 0) yet
      if (
        attempt === 0 &&
        optionsEl.style.top === '0px' &&
        optionsEl.style.left === '0px' &&
        buttonRect &&
        (buttonRect.top > 20 || buttonRect.left > 20)
      ) {
        attempt += 1;
        openRafRef.current = requestAnimationFrame(runOpenAnimation);
        return;
      }

      const openedAbove = buttonRect
        ? optionsRect.top < buttonRect.top
        : (optionsEl.getAttribute('data-anchor')?.startsWith('top') ?? false);
      openedAboveRef.current = openedAbove;
      optionsEl.style.transformOrigin = openedAbove ? 'bottom left' : 'top left';

      phaseRef.current = 'open';
      syncHighlight(true);

      const openMs = getMotionDuration(
        MOTION_DURATIONS.menuOpen.desktop,
        MOTION_DURATIONS.menuOpen.keyboard,
      );
      const reduced = prefersReducedMotion();

      optionsEl.style.opacity = '1';
      optionsEl.style.transform = '';

      if (reduced) {
        const anim = optionsEl.animate([{ opacity: 0 }, { opacity: 1 }], {
          duration: openMs,
          easing: 'ease-out',
        });
        anim.onfinish = () => {
          if (menuAnimRef.current === anim) menuAnimRef.current = null;
        };
        menuAnimRef.current = anim;
        return;
      }

      const dy = openedAbove ? 6 : -6;
      const menuAnim = optionsEl.animate(
        [
          { opacity: 0, transform: `translate3d(0, ${dy}px, 0) scale(0.95, 0.88)` },
          { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1, 1)' },
        ],
        { duration: openMs, easing: EASE_MORPH },
      );
      menuAnim.onfinish = () => {
        if (menuAnimRef.current === menuAnim) menuAnimRef.current = null;
      };
      menuAnimRef.current = menuAnim;

      // Stagger visible ListboxOption items by STAGGER_MS (25ms, capped at index 7) after ~45% open progress
      cancelItemAnims();
      const baseDelay = Math.round(openMs * 0.45);
      const itemDuration = getMotionDuration(150, 110);
      const optionNodes = Array.from(innerEl.querySelectorAll<HTMLElement>('[role="option"]'));
      const scrollTop = optionsEl.scrollTop;
      const viewHeight = optionsEl.clientHeight;
      const viewBottom = scrollTop + viewHeight;
      const focusedEl = lastFocusedElRef.current;

      let visIdx = 0;
      let focusedDelay: number | null = null;
      for (const optEl of optionNodes) {
        const top = optEl.offsetTop;
        const bottom = top + optEl.offsetHeight;
        const isVisible = viewHeight === 0 || (bottom > scrollTop && top < viewBottom);
        if (!isVisible) continue;

        const delay = baseDelay + Math.min(visIdx, 7) * STAGGER_MS;
        if (optEl === focusedEl) {
          focusedDelay = delay;
        }
        const itemAnim = optEl.animate(
          [
            { opacity: 0, transform: `translate3d(0, ${openedAbove ? 4 : -4}px, 0)` },
            { opacity: 1, transform: 'translate3d(0, 0, 0)' },
          ],
          {
            duration: itemDuration,
            delay,
            easing: EASE_MORPH,
            fill: 'backwards',
          },
        );
        itemAnimsRef.current.push(itemAnim);
        itemAnimMapRef.current.set(optEl, itemAnim);
        visIdx += 1;
      }

      // Fade initial highlight pill in sync with the focused option so inverted text stays legible
      const pillEl = highlightRef.current;
      if (focusedEl && pillEl && focusedDelay !== null) {
        const prev = highlightAnimRef.current;
        highlightAnimRef.current = null;
        prev?.cancel();
        const pillFade = pillEl.animate([{ opacity: 0 }, { opacity: 1 }], {
          duration: itemDuration,
          delay: focusedDelay,
          easing: 'ease-out',
          fill: 'backwards',
        });
        pillFade.onfinish = () => {
          if (highlightAnimRef.current === pillFade) {
            highlightAnimRef.current = null;
          }
        };
        highlightAnimRef.current = pillFade;
      }
    };

    openRafRef.current = requestAnimationFrame(runOpenAnimation);
  }, [open, rendered, optionsEl, innerEl, cancelAllAnims, cancelItemAnims, syncHighlight]);

  return (
    <div className={`relative ${className}`}>
      <ListboxButton
        ref={buttonRef}
        className="relative w-full cursor-pointer rounded-lg bg-white/75 py-1.5 pr-8 pl-3 text-left text-xs font-medium text-zinc-800 ring-1 ring-inset ring-zinc-900/10 transition hover:bg-white focus:outline-none dark:bg-white/[0.055] dark:text-zinc-100 dark:ring-white/10 dark:hover:bg-white/[0.09] data-open:ring-zinc-900/30 dark:data-open:ring-white/30 data-disabled:opacity-40 data-disabled:cursor-not-allowed"
      >
        <span className="block truncate font-mono">
          {tr(current ? current.label : placeholder)}
        </span>
        <span className="pointer-events-none absolute inset-y-0 right-0 flex items-center pr-2">
          <ChevronUpDownIcon className="size-4 text-zinc-400 dark:text-zinc-500" aria-hidden="true" />
        </span>
      </ListboxButton>

      {rendered && (
        <ListboxOptions
          ref={setOptionsEl}
          static
          modal={false}
          anchor="bottom start"
          className={`glass-popover z-50 [--anchor-gap:6px] max-h-64 w-(--button-width) min-w-[230px] overflow-auto rounded-xl p-1 text-xs shadow-xl focus:outline-none will-change-transform dark:shadow-[0_20px_48px_rgba(0,0,0,0.85)] ${
            open ? '' : 'pointer-events-none'
          }`}
        >
          <div ref={setInnerEl} className="relative">
            <div
              ref={highlightRef}
              aria-hidden="true"
              className="xjb-accent-pill pointer-events-none absolute inset-x-0 top-0 z-0 rounded-lg will-change-transform"
              style={{ opacity: 0, height: 0, transform: 'translate3d(0, 0, 0)' }}
            />
            {options.map((opt) => (
              <ListboxOption
                key={String(opt.value)}
                value={opt.value}
                className="group relative z-1 flex cursor-pointer items-center justify-between gap-2 rounded-lg py-1.5 pr-2.5 pl-7 text-zinc-800 transition-colors duration-100 select-none dark:text-zinc-200 data-focus:xjb-accent-fg"
              >
                <span className="truncate font-mono font-medium group-data-selected:font-semibold">
                  {tr(opt.label)}
                </span>
                {opt.sublabel && (
                  <span className="shrink-0 font-mono text-[11px] text-zinc-500 transition-colors duration-100 dark:text-zinc-400 group-data-focus:opacity-80">
                    {tr(opt.sublabel)}
                  </span>
                )}
                <span className="absolute inset-y-0 left-0 hidden items-center pl-2 text-zinc-900 transition-colors duration-100 dark:xjb-accent-text group-data-selected:flex group-data-focus:text-current">
                  <CheckIcon className="size-3.5" aria-hidden="true" />
                </span>
              </ListboxOption>
            ))}
          </div>
        </ListboxOptions>
      )}
    </div>
  );
}

export function HSelect<T extends string | number>({
  value,
  options,
  onChange,
  placeholder = '暂无选项',
  className = '',
  disabled = false,
}: {
  value: T;
  options: SelectOption<T>[];
  onChange: (val: T) => void;
  placeholder?: string;
  className?: string;
  disabled?: boolean;
}) {
  const current = options.find((o) => o.value === value) ?? options[0];
  const isEmpty = options.length === 0;

  return (
    <Listbox value={value} onChange={onChange} disabled={disabled || isEmpty}>
      {({ open }) => (
        <HSelectInner
          open={open}
          options={options}
          current={current}
          placeholder={tr(placeholder)}
          className={className}
        />
      )}
    </Listbox>
  );
}

/* ---- Segmented Control Tabs with Shared Sliding Pill ---- */
export function HSegmented<T extends string>({
  value,
  items,
  ariaLabel,
  onChange,
  disabled = false,
}: {
  value: T;
  items: Array<{ id: T; label: string }>;
  ariaLabel?: string;
  onChange: (val: T) => void;
  disabled?: boolean;
}) {
  const selectedIndex = Math.max(
    0,
    items.findIndex((i) => i.id === value),
  );
  const itemsSig = items.map((it) => `${it.id}:${tr(it.label)}`).join('|');

  const listRef = useRef<HTMLElement | null>(null);
  const pillRef = useRef<HTMLDivElement | null>(null);
  const tabRefs = useRef<Array<HTMLElement | null>>([]);
  const pillAnimRef = useRef<Animation | null>(null);
  const pillVisibleRef = useRef<boolean>(false);
  const prevIndexRef = useRef<number | null>(null);
  const selectedIndexRef = useRef<number>(selectedIndex);
  selectedIndexRef.current = selectedIndex;

  // Trim stale tab refs if option count decreases
  tabRefs.current.length = items.length;

  // Snap pill on initial mount & animate on selectedIndex changes
  useLayoutEffect(() => {
    const listEl = listRef.current;
    const pillEl = pillRef.current;
    const target = tabRefs.current[selectedIndex] ?? null;

    if (prevIndexRef.current === null || prevIndexRef.current === selectedIndex) {
      const vis = snapSlidingPill(listEl, pillEl, target, pillAnimRef.current);
      pillAnimRef.current = null;
      pillVisibleRef.current = vis;
      prevIndexRef.current = selectedIndex;
      return;
    }

    prevIndexRef.current = selectedIndex;
    const { animation, visible } = animateSlidingPill(listEl, pillEl, target, {
      desktopMs: MOTION_DURATIONS.pillSegmented.desktop,
      keyboardMs: MOTION_DURATIONS.pillSegmented.keyboard,
      wasVisible: pillVisibleRef.current,
      runningAnim: pillAnimRef.current,
    });
    pillAnimRef.current = animation;
    pillVisibleRef.current = visible;
    if (animation) {
      animation.addEventListener(
        'finish',
        () => {
          if (pillAnimRef.current === animation) {
            pillAnimRef.current = null;
          }
        },
        { once: true },
      );
    }
  }, [selectedIndex, itemsSig]);

  // Static resize exemption: snap immediately on container or window resize
  useEffect(() => {
    const listEl = listRef.current;
    if (!listEl) return;

    const snapCurrent = () => {
      const target = tabRefs.current[selectedIndexRef.current] ?? null;
      const vis = snapSlidingPill(listRef.current, pillRef.current, target, pillAnimRef.current);
      pillAnimRef.current = null;
      pillVisibleRef.current = vis;
    };

    let lastW = listEl.offsetWidth;
    let lastH = listEl.offsetHeight;
    const ro = new ResizeObserver(() => {
      const w = listEl.offsetWidth;
      const h = listEl.offsetHeight;
      if (w === lastW && h === lastH && pillVisibleRef.current) return;
      lastW = w;
      lastH = h;
      snapCurrent();
    });
    ro.observe(listEl);

    window.addEventListener('resize', snapCurrent, { passive: true });
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', snapCurrent);
      pillAnimRef.current?.cancel();
      pillAnimRef.current = null;
    };
  }, []);

  return (
    <TabGroup
      selectedIndex={selectedIndex}
      onChange={(idx) => {
        const item = items[idx];
        if (item) onChange(item.id);
      }}
    >
      <TabList
        ref={listRef}
        aria-label={ariaLabel}
        className={`relative inline-flex flex-wrap gap-0.5 rounded-lg bg-zinc-900/[0.05] p-0.5 ring-1 ring-inset ring-zinc-900/[0.07] dark:bg-white/[0.045] dark:ring-white/8 ${
          disabled ? 'pointer-events-none opacity-40' : ''
        }`}
      >
        <div
          ref={pillRef}
          aria-hidden="true"
          className="xjb-sliding-pill xjb-accent-pill rounded-md"
          style={{ opacity: 0 }}
        />
        {items.map((it, idx) => (
          <Tab
            key={it.id}
            disabled={disabled}
            ref={(el: HTMLElement | null) => {
              tabRefs.current[idx] = el;
            }}
            className="relative z-1 cursor-pointer rounded-md px-3 py-1.5 text-xs font-medium text-zinc-600 transition-colors focus:outline-none dark:text-zinc-400 data-hover:text-zinc-950 dark:data-hover:text-white data-selected:font-semibold data-selected:xjb-accent-fg"
          >
            {tr(it.label)}
          </Tab>
        ))}
      </TabList>
    </TabGroup>
  );
}

/* ---- Machined Monochrome Precision Slider (Pure GPU scaleX Fill) ---- */
export function HSlider({
  label,
  help,
  value,
  min,
  max,
  step = 1,
  unit = '',
  disabled = false,
  onChange,
  onCommit,
}: {
  label: string;
  help: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  unit?: string;
  disabled?: boolean;
  onChange: (val: number) => void;
  onCommit?: (val: number) => void;
}) {
  const pct = Math.max(0, Math.min(100, ((value - min) / Math.max(1, max - min)) * 100));
  const dirtyRef = React.useRef(false);
  const commitValue = (v: number) => {
    if (disabled || !dirtyRef.current) return;
    dirtyRef.current = false;
    onCommit?.(v);
  };

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2 text-[13px]">
        <span className="inline-flex items-center gap-1.5 font-medium text-zinc-700 dark:text-zinc-200">
          <span className={disabled ? 'opacity-55' : undefined}>{tr(label)}</span>
          <ControlHelp label={label} text={help} />
        </span>
        <span className={`xjb-val-pill rounded-md px-2 py-0.5 font-mono text-[11.5px] font-semibold tabular-nums ${disabled ? 'opacity-55' : ''}`}>
          {value}
          {unit}
        </span>
      </div>
      <div className={`relative flex h-5 items-center ${disabled ? 'opacity-40' : ''}`}>
        <div className="pointer-events-none absolute inset-x-0 h-[7px] overflow-hidden rounded-[4px] bg-zinc-900/12 dark:bg-white/[0.10]">
          <div
            className="xjb-slider-fill h-full w-full origin-left will-change-transform"
            style={{ transform: `scaleX(${pct / 100})` }}
          />
          <div className="pixel-segment-overlay absolute inset-0" />
        </div>
        <input
          type="range"
          aria-label={tr(label)}
          min={min}
          max={max}
          step={step}
          value={value}
          disabled={disabled}
          onChange={(e) => {
            dirtyRef.current = true;
            onChange(Number(e.target.value));
          }}
          onPointerUp={(e) => commitValue(Number((e.target as HTMLInputElement).value))}
          onMouseUp={(e) => commitValue(Number((e.target as HTMLInputElement).value))}
          onKeyUp={(e) => commitValue(Number((e.target as HTMLInputElement).value))}
          onBlur={(e) => commitValue(Number((e.target as HTMLInputElement).value))}
          className="h-range relative z-10 w-full disabled:cursor-not-allowed"
        />
      </div>
    </div>
  );
}

/* ---- Crisp Frosted Input ---- */
export function HInput({
  id,
  value,
  onChange,
  placeholder,
  type = 'text',
  className = '',
  mono = false,
  disabled = false,
}: {
  id?: string;
  value: string | number;
  onChange: (val: string) => void;
  placeholder?: string;
  type?: 'text' | 'number';
  className?: string;
  mono?: boolean;
  disabled?: boolean;
}) {
  return (
    <input
      id={id}
      type={type}
      value={value}
      disabled={disabled}
      placeholder={tr(placeholder)}
      onChange={(e) => onChange(e.target.value)}
      className={`rounded-lg bg-white/75 px-3 py-1.5 text-xs text-zinc-900 placeholder:text-zinc-400 ring-1 ring-inset ring-zinc-900/10 transition focus:bg-white focus:ring-zinc-900/35 focus:outline-none disabled:cursor-not-allowed disabled:opacity-40 dark:bg-white/[0.05] dark:text-zinc-100 dark:placeholder:text-zinc-500 dark:ring-white/10 dark:focus:bg-white/[0.09] dark:focus:ring-white/30 ${
        mono ? 'font-mono tabular-nums' : ''
      } ${className}`}
    />
  );
}

/* ---- Opaque FLIP Confirm Dialog (Grows From Trigger & Shrinks Back) ---- */
function getDialogTriggerRect(el: HTMLElement | null | undefined): DOMRect | null {
  if (!el || !el.isConnected) return null;
  if (el === document.body || el === document.documentElement) return null;
  const r = el.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0) return null;
  if (r.width > window.innerWidth * 0.85 && r.height > window.innerHeight * 0.85) {
    return null;
  }
  return r;
}

function buildFlipTransform(fromRect: DOMRect | null, restRect: DOMRect): string {
  if (!fromRect || restRect.width <= 0 || restRect.height <= 0) {
    return 'translate3d(0, 12px, 0) scale(0.92, 0.92)';
  }
  const dx = fromRect.left + fromRect.width / 2 - (restRect.left + restRect.width / 2);
  const dy = fromRect.top + fromRect.height / 2 - (restRect.top + restRect.height / 2);
  const sx = Math.max(0.06, Math.min(1, fromRect.width / restRect.width));
  const sy = Math.max(0.06, Math.min(1, fromRect.height / restRect.height));
  return `translate3d(${dx}px, ${dy}px, 0) scale(${sx}, ${sy})`;
}

export function HConfirmDialog({
  open,
  triggerEl,
  title,
  description,
  confirmLabel,
  cancelLabel = '取消',
  danger = false,
  onConfirm,
  onClose,
}: {
  open: boolean;
  triggerEl?: HTMLElement | null;
  title: string;
  description: React.ReactNode;
  confirmLabel: string;
  cancelLabel?: string;
  danger?: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const [rendered, setRendered] = useState(false);
  const [panelEl, setPanelEl] = useState<HTMLElement | null>(null);
  const [contentEl, setContentEl] = useState<HTMLDivElement | null>(null);

  const originElRef = useRef<HTMLElement | null>(null);
  const originRectRef = useRef<DOMRect | null>(null);
  const restoreOnCloseRef = useRef<boolean>(false);
  const phaseRef = useRef<'closed' | 'open' | 'closing'>('closed');
  const confirmedRef = useRef<boolean>(false);

  useLayoutEffect(() => {
    if (open) {
      confirmedRef.current = false;
    }
  }, [open]);

  const backdropRef = useRef<HTMLElement | null>(null);

  const panelAnimRef = useRef<Animation | null>(null);
  const panelOpacityAnimRef = useRef<Animation | null>(null);
  const contentAnimRef = useRef<Animation | null>(null);
  const backdropAnimRef = useRef<Animation | null>(null);
  const closeTimerRef = useRef<number | null>(null);

  // Capture trigger element & rect in useLayoutEffect BEFORE Dialog mounts FocusTrap
  useLayoutEffect(() => {
    if (open && !rendered) {
      const fallback = saveActiveFocus();
      const resolved =
        triggerEl ??
        (fallback && fallback !== document.body && fallback !== document.documentElement
          ? fallback
          : null);
      originElRef.current = resolved;
      originRectRef.current = getDialogTriggerRect(resolved);
      setRendered(true);
    } else if (open && triggerEl && originElRef.current !== triggerEl) {
      originElRef.current = triggerEl;
      originRectRef.current = getDialogTriggerRect(triggerEl);
    }
  }, [open, rendered, triggerEl]);

  const cancelAllAnims = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    const pAnim = panelAnimRef.current;
    panelAnimRef.current = null;
    pAnim?.cancel();

    const pOpAnim = panelOpacityAnimRef.current;
    panelOpacityAnimRef.current = null;
    pOpAnim?.cancel();

    const cAnim = contentAnimRef.current;
    contentAnimRef.current = null;
    cAnim?.cancel();

    const bAnim = backdropAnimRef.current;
    backdropAnimRef.current = null;
    bAnim?.cancel();
  }, []);

  useEffect(() => {
    return () => {
      cancelAllAnims();
      phaseRef.current = 'closed';
    };
  }, [cancelAllAnims]);

  // Restore focus AFTER Dialog unmounts and releases inert / FocusTrap
  useEffect(() => {
    if (!rendered && restoreOnCloseRef.current) {
      restoreOnCloseRef.current = false;
      restoreFocusSafely(originElRef.current);
    }
  }, [rendered]);

  useLayoutEffect(() => {
    if (!rendered) {
      phaseRef.current = 'closed';
      return;
    }

    const backdropEl = backdropRef.current;

    if (!open) {
      // Already closing: let active close animation / failsafe timer finish unless DOM unmounted
      if (phaseRef.current === 'closing') {
        if (!panelEl || !contentEl) {
          cancelAllAnims();
          phaseRef.current = 'closed';
          restoreOnCloseRef.current = true;
          setRendered(false);
        }
        return;
      }

      // Closed before Portal mounted or from any non-open phase: immediately unmount to release inert
      if (!panelEl || !contentEl || phaseRef.current !== 'open') {
        cancelAllAnims();
        phaseRef.current = 'closed';
        restoreOnCloseRef.current = true;
        setRendered(false);
        return;
      }

      phaseRef.current = 'closing';

      // Capture live visual rects & opacities BEFORE canceling any in-flight open animation
      const liveRect = panelEl.getBoundingClientRect();
      const parsedPanelOpacity = parseFloat(getComputedStyle(panelEl).opacity);
      const livePanelOpacity = Number.isFinite(parsedPanelOpacity) ? parsedPanelOpacity : 1;
      const parsedContentOpacity = parseFloat(getComputedStyle(contentEl).opacity);
      const liveContentOpacity = Number.isFinite(parsedContentOpacity) ? parsedContentOpacity : 1;
      const parsedBackdropOpacity = backdropEl
        ? parseFloat(getComputedStyle(backdropEl).opacity)
        : 1;
      const liveBackdropOpacity = Number.isFinite(parsedBackdropOpacity)
        ? parsedBackdropOpacity
        : 1;

      cancelAllAnims();

      panelEl.style.transform = '';
      panelEl.style.opacity = '';
      contentEl.style.opacity = '';
      if (backdropEl) backdropEl.style.opacity = '';

      const restRect = panelEl.getBoundingClientRect();
      const closeMs = getMotionDuration(
        MOTION_DURATIONS.dialogClose.desktop,
        MOTION_DURATIONS.dialogClose.keyboard,
      );
      const reduced = prefersReducedMotion();

      if (backdropEl) {
        const bAnim = backdropEl.animate([{ opacity: liveBackdropOpacity }, { opacity: 0 }], {
          duration: closeMs,
          easing: 'ease-out',
          fill: 'forwards',
        });
        backdropAnimRef.current = bAnim;
      }

      let closeMainAnim: Animation;

      if (reduced) {
        closeMainAnim = panelEl.animate([{ opacity: livePanelOpacity }, { opacity: 0 }], {
          duration: closeMs,
          easing: 'ease-out',
          fill: 'forwards',
        });
        panelAnimRef.current = closeMainAnim;
      } else {
        const fromTransform = buildFlipTransform(liveRect, restRect);
        const liveOriginRect =
          getDialogTriggerRect(triggerEl ?? originElRef.current) ?? originRectRef.current;
        const toTransform = buildFlipTransform(liveOriginRect, restRect);

        // Fade inner content out in first 30% before panel shrinks down
        const cAnim = contentEl.animate(
          [
            { opacity: liveContentOpacity, offset: 0 },
            { opacity: 0, offset: 0.3 },
            { opacity: 0, offset: 1 },
          ],
          {
            duration: closeMs,
            easing: 'ease-out',
            fill: 'forwards',
          },
        );
        contentAnimRef.current = cAnim;

        // Continuous EASE_MORPH shrink back to trigger rect
        closeMainAnim = panelEl.animate(
          [{ transform: fromTransform }, { transform: toTransform }],
          {
            duration: closeMs,
            easing: EASE_MORPH,
            fill: 'forwards',
          },
        );
        // Stay opaque through shrink body, dissolve cleanly into trigger silhouette at tail
        const pOpacityAnim = panelEl.animate(
          [
            { opacity: livePanelOpacity, offset: 0 },
            { opacity: livePanelOpacity, offset: 0.72 },
            { opacity: 0, offset: 1 },
          ],
          {
            duration: closeMs,
            easing: 'ease-out',
            fill: 'forwards',
          },
        );
        panelAnimRef.current = closeMainAnim;
        panelOpacityAnimRef.current = pOpacityAnim;
      }

      let settled = false;
      const finishClose = () => {
        if (settled || phaseRef.current !== 'closing' || panelAnimRef.current !== closeMainAnim) {
          return;
        }
        settled = true;
        panelEl.style.opacity = '0';
        contentEl.style.opacity = '0';
        if (backdropEl) backdropEl.style.opacity = '0';
        cancelAllAnims();
        phaseRef.current = 'closed';
        restoreOnCloseRef.current = true;
        setRendered(false);
      };

      closeMainAnim.onfinish = finishClose;
      closeMainAnim.oncancel = finishClose;
      closeTimerRef.current = window.setTimeout(finishClose, closeMs + 120);
      return;
    }

    if (!panelEl || !contentEl) return;

    const wasClosing = phaseRef.current === 'closing';
    if (phaseRef.current === 'open' && !wasClosing) return;

    // Capture live state BEFORE canceling if reopening mid-close
    const liveRect = wasClosing ? panelEl.getBoundingClientRect() : null;
    const livePanelOpacity = wasClosing
      ? Number.isFinite(parseFloat(getComputedStyle(panelEl).opacity))
        ? parseFloat(getComputedStyle(panelEl).opacity)
        : 0
      : null;
    const liveContentOpacity = wasClosing
      ? Number.isFinite(parseFloat(getComputedStyle(contentEl).opacity))
        ? parseFloat(getComputedStyle(contentEl).opacity)
        : 0
      : 0;
    const liveBackdropOpacity =
      wasClosing && backdropEl
        ? Number.isFinite(parseFloat(getComputedStyle(backdropEl).opacity))
          ? parseFloat(getComputedStyle(backdropEl).opacity)
          : 0
        : 0;

    cancelAllAnims();
    restoreOnCloseRef.current = false;
    phaseRef.current = 'open';

    // Ensure resting layout before measuring natural centered rect
    panelEl.style.transform = '';
    panelEl.style.opacity = '';
    contentEl.style.opacity = '';
    if (backdropEl) backdropEl.style.opacity = '';

    const restRect = panelEl.getBoundingClientRect();
    const openMs = getMotionDuration(
      MOTION_DURATIONS.dialogOpen.desktop,
      MOTION_DURATIONS.dialogOpen.keyboard,
    );
    const reduced = prefersReducedMotion();

    if (backdropEl) {
      const bAnim = backdropEl.animate([{ opacity: liveBackdropOpacity }, { opacity: 1 }], {
        duration: openMs,
        easing: 'ease-out',
      });
      bAnim.onfinish = () => {
        if (backdropAnimRef.current === bAnim) backdropAnimRef.current = null;
      };
      backdropAnimRef.current = bAnim;
    }

    if (reduced) {
      const pAnim = panelEl.animate([{ opacity: livePanelOpacity ?? 0 }, { opacity: 1 }], {
        duration: openMs,
        easing: 'ease-out',
      });
      pAnim.onfinish = () => {
        if (panelAnimRef.current === pAnim) panelAnimRef.current = null;
      };
      panelAnimRef.current = pAnim;
      return;
    }

    const resolvedOriginRect = wasClosing
      ? liveRect
      : (getDialogTriggerRect(triggerEl ?? originElRef.current) ?? originRectRef.current);
    if (!wasClosing && resolvedOriginRect) {
      originRectRef.current = resolvedOriginRect;
    }

    const fromTransform = buildFlipTransform(resolvedOriginRect, restRect);
    const startOpacity = livePanelOpacity ?? (resolvedOriginRect ? 0.9 : 0);

    const pAnim = panelEl.animate(
      [
        { transform: fromTransform, opacity: startOpacity },
        { transform: 'translate3d(0, 0, 0) scale(1, 1)', opacity: 1 },
      ],
      {
        duration: openMs,
        easing: EASE_MORPH,
      },
    );
    pAnim.onfinish = () => {
      if (panelAnimRef.current === pAnim) panelAnimRef.current = null;
    };
    panelAnimRef.current = pAnim;

    // Inner content fades in after 48% progress so text never distorts during growth
    const cAnim = contentEl.animate(
      wasClosing
        ? [{ opacity: liveContentOpacity }, { opacity: 1 }]
        : [
            { opacity: 0, offset: 0 },
            { opacity: 0, offset: 0.48 },
            { opacity: 1, offset: 1 },
          ],
      {
        duration: openMs,
        easing: 'ease-out',
      },
    );
    cAnim.onfinish = () => {
      if (contentAnimRef.current === cAnim) contentAnimRef.current = null;
    };
    contentAnimRef.current = cAnim;
  }, [open, rendered, panelEl, contentEl, triggerEl, cancelAllAnims]);

  const handleRequestClose = useCallback(() => {
    if (!open) return;
    onClose();
  }, [open, onClose]);

  return (
    <Dialog open={rendered} onClose={handleRequestClose} className="fixed inset-0 z-50">
      <DialogBackdrop
        ref={backdropRef}
        className={`fixed inset-0 bg-zinc-950/45 backdrop-blur-sm data-closed:pointer-events-none dark:bg-black/65 ${
          open ? '' : 'pointer-events-none'
        }`}
      />
      <div
        className={`fixed inset-0 z-50 flex items-center justify-center p-4 ${
          open ? '' : 'pointer-events-none'
        }`}
      >
        <DialogPanel
          ref={setPanelEl}
          className="glass-modal w-full max-w-md overflow-hidden rounded-2xl p-6 shadow-2xl will-change-transform dark:shadow-[0_24px_64px_rgba(0,0,0,0.85)]"
        >
          <div ref={setContentEl}>
            <DialogTitle className="text-base font-semibold text-zinc-900 dark:text-white">
              {tr(title)}
            </DialogTitle>
            <p className="mt-2 text-xs leading-relaxed text-zinc-600 dark:text-zinc-400">
              {tr(description)}
            </p>
            <div className="mt-5 flex justify-end gap-2">
              <HButton variant="secondary" size="sm" onClick={handleRequestClose}>
                {tr(cancelLabel)}
              </HButton>
              <HButton
                variant={danger ? 'danger' : 'primary'}
                size="sm"
                onClick={() => {
                  if (!open || confirmedRef.current) return;
                  confirmedRef.current = true;
                  onConfirm();
                  onClose();
                }}
              >
                {tr(confirmLabel)}
              </HButton>
            </div>
          </div>
        </DialogPanel>
      </div>
    </Dialog>
  );
}

export function HCollapse({
  open,
  children,
  className = '',
  innerClassName = '',
  unmountOnExit = false,
  allowOverflowWhenOpen = true,
  onExpanded,
}: {
  open: boolean;
  children: React.ReactNode;
  className?: string;
  innerClassName?: string;
  unmountOnExit?: boolean;
  allowOverflowWhenOpen?: boolean;
  onExpanded?: () => void;
}) {
  const [mounted, setMounted] = useState(() => (unmountOnExit ? open : true));
  const mountedRef = useRef(mounted);
  mountedRef.current = mounted;
  const [visualOpen, setVisualOpen] = useState(open);
  const [settledOpen, setSettledOpen] = useState(open);
  const prevOpenRef = useRef(open);
  const expandNotifiedRef = useRef(open);
  const onExpandedRef = useRef(onExpanded);
  onExpandedRef.current = onExpanded;
  const rootRef = useRef<HTMLDivElement | null>(null);

  const finishOpenSettle = () => {
    setSettledOpen(true);
    if (!expandNotifiedRef.current) {
      expandNotifiedRef.current = true;
      onExpandedRef.current?.();
    }
  };

  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;

    if (open) {
      if (!wasOpen) {
        expandNotifiedRef.current = false;
      }
      let raf = 0;
      if (!mountedRef.current) {
        mountedRef.current = true;
        setMounted(true);
        setSettledOpen(false);
        setVisualOpen(false);
        raf = window.requestAnimationFrame(() => {
          if (rootRef.current) {
            void rootRef.current.offsetHeight;
          }
          setVisualOpen(true);
        });
      } else {
        setVisualOpen(true);
      }

      // Fallback timer for prefers-reduced-motion or backgrounded tabs where transitionend may not fire
      const fallbackMs = prefersReducedMotion() ? 170 : 450;
      const timer = window.setTimeout(() => {
        finishOpenSettle();
      }, fallbackMs);

      return () => {
        if (raf) window.cancelAnimationFrame(raf);
        window.clearTimeout(timer);
      };
    }

    expandNotifiedRef.current = false;
    setSettledOpen(false);
    setVisualOpen(false);
    if (!unmountOnExit) return;

    const unmountMs = prefersReducedMotion() ? 170 : 320;
    const timer = window.setTimeout(() => {
      mountedRef.current = false;
      setMounted(false);
    }, unmountMs);
    return () => window.clearTimeout(timer);
  }, [open, unmountOnExit]);

  const isExpanded = open && visualOpen;
  const overflowCls =
    isExpanded && settledOpen && allowOverflowWhenOpen ? 'overflow-visible' : 'overflow-hidden';

  return (
    <div
      ref={rootRef}
      data-open={isExpanded ? 'true' : 'false'}
      aria-hidden={!open || undefined}
      inert={!open ? true : undefined}
      onTransitionEnd={(e) => {
        if (e.target !== e.currentTarget || e.propertyName !== 'grid-template-rows') return;
        if (open) {
          finishOpenSettle();
        } else if (unmountOnExit) {
          mountedRef.current = false;
          setMounted(false);
        }
      }}
      className={`xjb-collapse ${!open ? 'pointer-events-none' : ''} ${className}`}
    >
      <div className={`min-h-0 ${overflowCls}`}>
        {mounted ? (
          innerClassName ? (
            <div className={innerClassName}>{children}</div>
          ) : (
            children
          )
        ) : null}
      </div>
    </div>
  );
}
