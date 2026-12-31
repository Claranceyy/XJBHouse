import { useCallback, useEffect, useRef, useState } from 'react';
import type { TelemetryState } from '../types';
import { BaseMonitor, HealthMonitor, type BaseVisibility } from './trackingMonitor';

export function useDesktopTelemetry() {
  const [monitors] = useState(() => ({ bases: new BaseMonitor(), health: new HealthMonitor() }));
  const [snapshot, set] = useState(() => ({
    liveState: null as TelemetryState | null,
    visibleBases: null as BaseVisibility,
    health: monitors.health.update(null, 0),
  }));
  const update = useCallback(
    (liveState: TelemetryState | null) => {
      const now = performance.now();
      set({
        liveState,
        visibleBases: monitors.bases.update(liveState, now),
        health: monitors.health.update(liveState, now),
      });
    },
    [monitors],
  );
  return { ...snapshot, setLiveState: update };
}

export function useOverlayBases(state: TelemetryState | null) {
  const [monitor] = useState(() => new BaseMonitor());
  const [visible, set] = useState<BaseVisibility>(null);
  const previous = useRef('');
  useEffect(() => {
    const next = monitor.update(state, performance.now());
    const key = next ? 'seen:' + Array.from(next).join(',') : '';
    if (key !== previous.current) {
      previous.current = key;
      set(next);
    }
  }, [state, monitor]);
  return visible;
}
