import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { WifiIcon } from '@heroicons/react/20/solid';
import { callBridge, hardwareJobs, sendTelemetryCmd } from '../backend';
import { msg, tr } from '../i18n';
import {
  createDoormanPairing, pairingBlock, type PairingSnapshot, type PairingStatus,
} from '../lib/doormanPairing';
import type { BridgeDongle } from '../types';
import { HButton } from './ui';

export function useDoormanPairing(
  snapshot: PairingSnapshot,
  flashing: { current: boolean },
  refresh: () => Promise<void>,
  toast: (message: string, error?: boolean) => void,
) {
  const latest = useRef(snapshot);
  const [status, setStatus] = useState<PairingStatus | null>(null);
  const [controller] = useState(() => createDoormanPairing({
    now: () => performance.now(),
    read: () => ({
      ...latest.current,
      blocked: latest.current.blocked || flashing.current || hardwareJobs.busy,
    }),
    bridge: async (method, params) => {
      await callBridge(method, params);
      void refresh();
    },
    telemetry: sendTelemetryCmd,
    changed: setStatus,
    toast,
  }));

  useLayoutEffect(() => {
    latest.current = snapshot;
    controller.observe();
  }, [controller, snapshot.dongles, snapshot.driver, snapshot.wiredPair, snapshot.blocked]);

  useEffect(() => {
    if (!status || status.stopping) return;
    const timeout = window.setTimeout(controller.observe, Math.max(0, status.deadline - performance.now()));
    // SteamVR already supplies live receiver state. Only poll the bridge in direct mode.
    const poll = window.setInterval(() => {
      controller.observe();
      if (!latest.current.driver && !flashing.current && !hardwareJobs.busy) void refresh();
    }, 500);
    return () => {
      window.clearTimeout(timeout);
      window.clearInterval(poll);
    };
  }, [status, controller, flashing, refresh]);

  // Keep the controls and OTA exclusion active across the short gap between devices.
  // The controller itself always sees the original reports.
  const dongles = useMemo(() => status
    ? snapshot.dongles.map(d => d.serial === status.serial ? { ...d, pairing: true } : d)
    : snapshot.dongles, [snapshot.dongles, status]);
  return { dongles, status, controller, snapshot };
}

export type PairingControls = ReturnType<typeof useDoormanPairing>;

export function pairingLabel(status: PairingStatus | null, serial: string) {
  return status?.serial === serial && status.added > 0
    ? msg('本次已配对 {0} 台', status.added)
    : tr('配对中');
}

export function DoormanPairButton({ controls, dongle, enabled, compact = false }: {
  controls: PairingControls;
  dongle: BridgeDongle;
  enabled: boolean;
  compact?: boolean;
}) {
  const { controller, status, snapshot } = controls;
  const { serial, pairing } = dongle;
  const deadline = status?.serial === serial ? status.deadline : 0;
  const [secondsLeft, setSecondsLeft] = useState(0);
  useLayoutEffect(() => {
    if (!enabled) return;
    return () => controller.cancel(serial);
  }, [enabled, serial, controller]);
  useLayoutEffect(() => {
    if (!deadline) return;
    const tick = () => setSecondsLeft(Math.max(0, Math.ceil((deadline - performance.now()) / 1000)));
    tick();
    const id = window.setInterval(tick, 250);
    return () => window.clearInterval(id);
  }, [deadline]);

  const reason = status && status.serial !== serial ? '其他接收器正在配对'
    : pairing ? '' : pairingBlock(dongle, snapshot);
  return (
    <HButton
      variant={pairing ? 'amber' : 'primary'}
      size={compact ? 'sm' : 'md'}
      className={compact ? '' : 'w-full'}
      disabled={!enabled || snapshot.blocked || !!status?.stopping || !!reason}
      onClick={() => controller.press(serial, pairing)}
    >
      <WifiIcon className={compact ? 'size-3.5' : 'size-4'} />
      {reason ? tr(reason) : deadline && !status?.stopping
        ? msg('停止配对（{0} 秒）', secondsLeft)
        : tr(pairing ? '停止配对' : '开始配对（30 秒）')}
    </HButton>
  );
}
