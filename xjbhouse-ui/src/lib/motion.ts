import { useEffect, useState } from 'react';

export type InputModality = 'pointer' | 'keyboard';

/** Shared timing curves per continuity animation specification */
export const EASE_MORPH = 'cubic-bezier(0.32, 0.72, 0, 1)';
export const EASE_SHIFT = 'ease-in-out';
export const STAGGER_MS = 25;
export const REDUCED_FADE_MS = 150;

/** Desktop (2/3 of mobile) and keyboard-accelerated durations (ms) */
export const MOTION_DURATIONS = {
  pillNav: { desktop: 280, keyboard: 200 },
  pillSegmented: { desktop: 270, keyboard: 190 },
  pillTheme: { desktop: 260, keyboard: 180 },
  menuOpen: { desktop: 250, keyboard: 180 },
  menuClose: { desktop: 190, keyboard: 140 },
  dialogOpen: { desktop: 300, keyboard: 210 },
  dialogClose: { desktop: 260, keyboard: 190 },
  highlight: { desktop: 145, keyboard: 105 },
  reflow: { desktop: 260, keyboard: 190 },
  toastEnter: { desktop: 240, keyboard: 180 },
  toastShift: { desktop: 220, keyboard: 170 },
  progress: { desktop: 180, keyboard: 140 },
} as const;

const KEYBOARD_NAV_KEYS = new Set([
  'Tab',
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'ArrowDown',
  'Enter',
  ' ',
  'Escape',
  'Home',
  'End',
]);

let lastInputModality: InputModality = 'pointer';
let inputListenersAttached = false;

function ensureInputTracker(): void {
  if (inputListenersAttached || typeof window === 'undefined') return;
  inputListenersAttached = true;

  window.addEventListener(
    'keydown',
    (e: KeyboardEvent) => {
      if (KEYBOARD_NAV_KEYS.has(e.key)) {
        lastInputModality = 'keyboard';
      }
    },
    { capture: true, passive: true },
  );

  // Covers both desktop mouse/touch and SteamVR synthetic laser PointerEvents
  window.addEventListener(
    'pointerdown',
    () => {
      lastInputModality = 'pointer';
    },
    { capture: true, passive: true },
  );
}

ensureInputTracker();

export function getInputModality(): InputModality {
  ensureInputTracker();
  return lastInputModality;
}

/** Synchronous query for OS prefers-reduced-motion */
export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** Subscribe to live OS prefers-reduced-motion toggles */
export function subscribeReducedMotion(onChange: (reduced: boolean) => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return () => {};
  }
  const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
  const handler = (e: MediaQueryListEvent) => onChange(e.matches);
  mq.addEventListener('change', handler);
  return () => mq.removeEventListener('change', handler);
}

/** React hook synced with OS prefers-reduced-motion */
export function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState<boolean>(() => prefersReducedMotion());

  useEffect(() => {
    setReduced(prefersReducedMotion());
    return subscribeReducedMotion(setReduced);
  }, []);

  return reduced;
}

/** Resolve duration honoring reduced-motion (150ms fade) and keyboard shortening */
export function getMotionDuration(desktopMs: number, keyboardMs?: number): number {
  if (prefersReducedMotion()) return REDUCED_FADE_MS;
  if (getInputModality() === 'keyboard') {
    return keyboardMs ?? Math.round(desktopMs * 0.72);
  }
  return desktopMs;
}

/** Same-document View Transitions capability check (Tauri / WebView2) */
export function supportsViewTransitions(): boolean {
  return (
    typeof document !== 'undefined' &&
    typeof (document as Document & { startViewTransition?: unknown }).startViewTransition ===
      'function'
  );
}

/** Run state update inside View Transition when supported; gracefully degrade otherwise */
export function runViewTransition(update: () => void | Promise<void>): void {
  if (prefersReducedMotion() || !supportsViewTransitions()) {
    void update();
    return;
  }
  try {
    const doc = document as Document & {
      startViewTransition: (cb: () => void | Promise<void>) => { finished: Promise<void> };
    };
    doc.startViewTransition(update);
  } catch {
    void update();
  }
}

export interface RelativeBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export function measureRelativeBox(container: HTMLElement, target: HTMLElement): RelativeBox {
  const cRect = container.getBoundingClientRect();
  const r = target.getBoundingClientRect();
  return {
    x: r.left - cRect.left + container.scrollLeft,
    y: r.top - cRect.top + container.scrollTop,
    w: r.width,
    h: r.height,
  };
}

/**
 * Snap a shared sliding pill immediately with zero transition.
 * Used on initial mount and window/container resize (static exemption).
 */
export function snapSlidingPill(
  container: HTMLElement | null,
  pill: HTMLElement | null,
  target: HTMLElement | null,
  runningAnim?: Animation | null,
): boolean {
  if (runningAnim) {
    runningAnim.cancel();
  }
  if (!container || !pill) return false;
  if (!target) {
    pill.style.opacity = '0';
    return false;
  }
  const box = measureRelativeBox(container, target);
  if (box.w <= 0 || box.h <= 0) {
    pill.style.opacity = '0';
    return false;
  }
  pill.style.width = `${box.w}px`;
  pill.style.height = `${box.h}px`;
  pill.style.transform = `translate3d(${box.x}px, ${box.y}px, 0) scale(1, 1)`;
  pill.style.opacity = '1';
  return true;
}

export interface AnimatePillOptions {
  desktopMs: number;
  keyboardMs?: number;
  wasVisible: boolean;
  runningAnim?: Animation | null;
}

/**
 * Animate a shared sliding pill purely via GPU transform (zero width/height/left/top animation).
 * - Horizontal same-row shift: leading-edge-first stretch + ~15% height compression (scaleY 0.85).
 * - Multi-row wrap: 2D transform glide.
 * - Mid-flight interruption: reads live interpolated rect before canceling previous Animation.
 * - Reduced motion: snaps position and plays 150ms opacity fade.
 */
export function animateSlidingPill(
  container: HTMLElement | null,
  pill: HTMLElement | null,
  target: HTMLElement | null,
  opts: AnimatePillOptions,
): { animation: Animation | null; visible: boolean } {
  if (!container || !pill) {
    return { animation: null, visible: false };
  }

  // Target absent (e.g. non-quick-pill selection): fade out cleanly
  if (!target) {
    if (opts.runningAnim) opts.runningAnim.cancel();
    if (!opts.wasVisible) {
      pill.style.opacity = '0';
      return { animation: null, visible: false };
    }
    const ms = getMotionDuration(160, 120);
    const anim = pill.animate([{ opacity: 1 }, { opacity: 0 }], {
      duration: ms,
      easing: 'ease-out',
      fill: 'forwards',
    });
    anim.onfinish = () => {
      pill.style.opacity = '0';
    };
    return { animation: anim, visible: false };
  }

  const dest = measureRelativeBox(container, target);
  if (dest.w <= 0 || dest.h <= 0) {
    return { animation: null, visible: opts.wasVisible };
  }

  // First appearance: snap position and fade in softly
  if (!opts.wasVisible) {
    snapSlidingPill(container, pill, target, opts.runningAnim);
    const anim = pill.animate([{ opacity: 0 }, { opacity: 1 }], {
      duration: getMotionDuration(160, 120),
      easing: 'ease-out',
    });
    return { animation: anim, visible: true };
  }

  // Capture current live visual box BEFORE canceling any in-flight animation
  const cRect = container.getBoundingClientRect();
  const pRect = pill.getBoundingClientRect();
  const from: RelativeBox = {
    x: pRect.left - cRect.left + container.scrollLeft,
    y: pRect.top - cRect.top + container.scrollTop,
    w: pRect.width,
    h: pRect.height,
  };

  if (opts.runningAnim) {
    opts.runningAnim.cancel();
  }

  // Commit final resting box immediately so transform lands at exact identity scale(1, 1)
  pill.style.width = `${dest.w}px`;
  pill.style.height = `${dest.h}px`;
  pill.style.transform = `translate3d(${dest.x}px, ${dest.y}px, 0) scale(1, 1)`;
  pill.style.opacity = '1';

  const ms = getMotionDuration(opts.desktopMs, opts.keyboardMs);

  if (prefersReducedMotion()) {
    const anim = pill.animate([{ opacity: 0.45 }, { opacity: 1 }], {
      duration: ms,
      easing: 'ease-out',
    });
    return { animation: anim, visible: true };
  }

  const dx = dest.x - from.x;
  const dy = dest.y - from.y;
  if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5 && Math.abs(dest.w - from.w) < 0.5) {
    return { animation: null, visible: true };
  }

  const sx0 = Math.max(0.2, from.w / Math.max(1, dest.w));
  const sy0 = Math.max(0.2, from.h / Math.max(1, dest.h));
  const tx0 = from.x + (from.w - dest.w) / 2;
  const ty0 = from.y + (from.h - dest.h) / 2;

  const sameRow = Math.abs(dy) < 10;
  let keyframes: Keyframe[];

  if (sameRow && Math.abs(dx) > 1.5) {
    const movingRight = dx > 0;
    const startL = from.x;
    const startR = from.x + from.w;
    const endL = dest.x;
    const endR = dest.x + dest.w;

    // Leading edge races ~82% ahead while trailing edge follows ~24% -> smooth stretch + 15% squeeze
    const midL = movingRight ? startL + (endL - startL) * 0.24 : startL + (endL - startL) * 0.82;
    const midR = movingRight ? startR + (endR - startR) * 0.82 : startR + (endR - startR) * 0.24;
    const maxW = Math.max(from.w, dest.w) * 1.48;
    const midW = Math.max(Math.min(from.w, dest.w), Math.min(midR - midL, maxW));
    const midCenterX = (midL + midR) / 2;
    const midTx = midCenterX - dest.w / 2;
    const midSx = midW / Math.max(1, dest.w);

    keyframes = [
      { transform: `translate3d(${tx0}px, ${ty0}px, 0) scale(${sx0}, ${sy0})`, offset: 0 },
      { transform: `translate3d(${midTx}px, ${dest.y}px, 0) scale(${midSx}, 0.85)`, offset: 0.36 },
      { transform: `translate3d(${dest.x}px, ${dest.y}px, 0) scale(1, 1)`, offset: 1 },
    ];
  } else {
    const midTx = (tx0 + dest.x) / 2;
    const midTy = (ty0 + dest.y) / 2;
    keyframes = [
      { transform: `translate3d(${tx0}px, ${ty0}px, 0) scale(${sx0}, ${sy0})`, offset: 0 },
      { transform: `translate3d(${midTx}px, ${midTy}px, 0) scale(1.06, 0.88)`, offset: 0.42 },
      { transform: `translate3d(${dest.x}px, ${dest.y}px, 0) scale(1, 1)`, offset: 1 },
    ];
  }

  const anim = pill.animate(keyframes, {
    duration: ms,
    easing: EASE_MORPH,
  });
  return { animation: anim, visible: true };
}

/** Capture keyed child bounding boxes before a layout mutation for FLIP transitions */
export function captureFlipRects(container: HTMLElement | null, attr = 'data-flip-id'): Map<string, DOMRect> {
  const map = new Map<string, DOMRect>();
  if (!container) return map;
  const nodes = container.querySelectorAll<HTMLElement>(`[${attr}]`);
  nodes.forEach((el) => {
    const id = el.getAttribute(attr);
    if (id) map.set(id, el.getBoundingClientRect());
  });
  return map;
}

/**
 * Play pure-transform FLIP transitions for children whose positions changed after render.
 * Exempts invisible/tiny deltas and degrades to 150ms fade under prefers-reduced-motion.
 */
export function playFlipTranslations(
  container: HTMLElement | null,
  prevRects: Map<string, DOMRect>,
  opts: {
    attr?: string;
    desktopMs?: number;
    keyboardMs?: number;
    easing?: string;
    animateEnter?: boolean;
  } = {},
): void {
  if (!container || prevRects.size === 0) return;
  const attr = opts.attr ?? 'data-flip-id';
  const ms = getMotionDuration(
    opts.desktopMs ?? MOTION_DURATIONS.reflow.desktop,
    opts.keyboardMs ?? MOTION_DURATIONS.reflow.keyboard,
  );
  const easing = opts.easing ?? EASE_SHIFT;
  const reduced = prefersReducedMotion();

  const nodes = container.querySelectorAll<HTMLElement>(`[${attr}]`);
  nodes.forEach((el) => {
    const id = el.getAttribute(attr);
    if (!id) return;
    const oldRect = prevRects.get(id);
    if (!oldRect) {
      if (opts.animateEnter) {
        el.animate(
          reduced
            ? [{ opacity: 0 }, { opacity: 1 }]
            : [
                { opacity: 0, transform: 'translate3d(0, 10px, 0) scale(0.98)' },
                { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' },
              ],
          { duration: ms, easing: EASE_MORPH },
        );
      }
      return;
    }

    if (reduced) return;

    const nextRect = el.getBoundingClientRect();
    const dx = oldRect.left - nextRect.left;
    const dy = oldRect.top - nextRect.top;
    if (Math.abs(dx) < 0.75 && Math.abs(dy) < 0.75) return;

    el.animate(
      [
        { transform: `translate3d(${dx}px, ${dy}px, 0)` },
        { transform: 'translate3d(0, 0, 0)' },
      ],
      { duration: ms, easing },
    );
  });
}

/** Focus restoration helper for dialogs and popovers (Section 5 accessibility) */
export function saveActiveFocus(): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  const active = document.activeElement;
  return active instanceof HTMLElement ? active : null;
}

export function restoreFocusSafely(el: HTMLElement | null | undefined): void {
  if (!el || !el.isConnected) return;
  try {
    el.focus({ preventScroll: true });
  } catch {
    el.focus();
  }
}
