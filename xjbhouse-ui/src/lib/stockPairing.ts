import type { TelemetryReceiver } from '../types';

export function idleStockReceivers(receivers: readonly TelemetryReceiver[]) {
  return receivers.filter(r =>
    r.kind === 'watchman' && r.serial?.trim() && (r.slot ?? -1) < 0 &&
    !r.linked && (r.connected === '' || r.connected === false)
  ).map(r => r.serial);
}
