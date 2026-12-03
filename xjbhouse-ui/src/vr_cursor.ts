import { onEvent, type VrInputEvent } from './backend';

const OVERLAY_BASE_W = 1440;
const OVERLAY_BASE_H = 900;

export function setupVrLaserController(opts: {
  onVisibilityChange: (visible: boolean, headless: boolean) => void;
  onKeyboardCommit: (text: string, userValue: number) => void;
}): void {
  const cursor = document.createElement('div');
  cursor.id = 'vrLaserCursor';
  cursor.style.display = 'none';
  document.body.appendChild(cursor);

  let cx = window.innerWidth * 0.5;
  let cy = window.innerHeight * 0.5;
  let pressedTarget: Element | null = null;

  function toClientCoords(ox = 0, oy = 0): [number, number] {
    const x = (ox / OVERLAY_BASE_W) * window.innerWidth;
    const y = (oy / OVERLAY_BASE_H) * window.innerHeight;
    return [
      Math.max(0, Math.min(window.innerWidth - 1, x)),
      Math.max(0, Math.min(window.innerHeight - 1, y)),
    ];
  }

  function updateRangeValueFromPoint(input: HTMLInputElement, clientX: number): void {
    const rect = input.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const min = Number(input.min || 0);
    const max = Number(input.max || 100);
    const step = Number(input.step || 1);
    const raw = min + ratio * (max - min);
    const stepped = Math.round(raw / step) * step;
    input.value = String(Math.max(min, Math.min(max, stepped)));
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  void onEvent<{ visible: boolean; headless?: boolean }>('xjb://vr-visibility', (p) => {
    opts.onVisibilityChange(Boolean(p.visible), Boolean(p.headless));
    if (!p.visible) {
      cursor.style.display = 'none';
    }
  });

  void onEvent<VrInputEvent[]>('xjb://vr-input', (events) => {
    for (const ev of events) {
      if (ev.kind === 'leave') {
        cursor.style.display = 'none';
        pressedTarget = null;
        continue;
      }

      if (ev.kind === 'key_done') {
        opts.onKeyboardCommit(ev.text ?? '', ev.user ?? 0);
        continue;
      }

      if (ev.kind === 'scroll') {
        const target = document.elementFromPoint(cx, cy);
        if (target) {
          let el: HTMLElement | null = target as HTMLElement;
          while (el && el !== document.body) {
            if (el.scrollHeight > el.clientHeight) {
              el.scrollTop -= (ev.dy ?? 0) * 48;
              break;
            }
            el = el.parentElement;
          }
        }
        continue;
      }

      if (ev.x !== undefined && ev.y !== undefined) {
        [cx, cy] = toClientCoords(ev.x, ev.y);
        cursor.style.display = 'block';
        cursor.style.left = `${cx}px`;
        cursor.style.top = `${cy}px`;
      }

      const hit = document.elementFromPoint(cx, cy);
      if (!hit) continue;

      if (ev.kind === 'move') {
        hit.dispatchEvent(
          new PointerEvent('pointermove', {
            bubbles: true,
            clientX: cx,
            clientY: cy,
            buttons: pressedTarget ? 1 : 0,
          }),
        );
        if (pressedTarget instanceof HTMLInputElement && pressedTarget.type === 'range') {
          updateRangeValueFromPoint(pressedTarget, cx);
        }
      } else if (ev.kind === 'down') {
        cursor.style.transform = 'scale(0.78)';
        pressedTarget = hit;
        hit.dispatchEvent(
          new PointerEvent('pointerdown', {
            bubbles: true,
            clientX: cx,
            clientY: cy,
            button: ev.button ?? 0,
            buttons: 1,
          }),
        );
        if (hit instanceof HTMLInputElement && hit.type === 'range') {
          updateRangeValueFromPoint(hit, cx);
        }
      } else if (ev.kind === 'up') {
        cursor.style.transform = 'scale(1)';
        hit.dispatchEvent(
          new PointerEvent('pointerup', {
            bubbles: true,
            clientX: cx,
            clientY: cy,
            button: ev.button ?? 0,
            buttons: 0,
          }),
        );
        if (pressedTarget) {
          const btn = (hit as HTMLElement).closest('button, label, a, input[type="checkbox"]');
          if (btn instanceof HTMLElement) {
            btn.click();
          }
        }
        pressedTarget = null;
      }
    }
  });
}
