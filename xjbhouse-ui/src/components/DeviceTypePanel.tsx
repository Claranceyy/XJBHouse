import { useEffect, useRef, useState } from 'react';
import { callBridge, formatBridgeError } from '../backend';
import type { DeviceTypeEntry, DeviceTypeScan, JobStatus } from '../types';
import { HButton, HCard, HConfirmDialog } from './ui';

type Target = { device: DeviceTypeEntry; kind: 'tracker' | 'controller' };
const kindName = (kind: string) => kind === 'tracker' ? '追踪器' : '手柄';

export function DeviceTypePanel({ steamvr }: { steamvr?: string }) {
  const [scan, setScan] = useState<DeviceTypeScan | null>(null);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<Target | null>(null);
  const [message, setMessage] = useState('');
  const mounted = useRef(false);
  const inFlight = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const run = async (target?: Target) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setPending(null);
    setMessage('');
    try {
      if (target) {
        const { device, kind } = target;
        let job = await callBridge<JobStatus>('devicetype.convert', {
          steamvr, serial: device.serial, pid: device.pid,
          expectedHwid: device.hwid, expectedModelName: device.modelName, to: kind,
        });
        while (job.running && mounted.current) {
          setMessage(job.statusText);
          await new Promise((resolve) => setTimeout(resolve, 300));
          if (!mounted.current) return;
          job = await callBridge<JobStatus>('job.status');
        }
        if (!mounted.current) return;
        if (!job.finished || !job.ok) throw new Error(job.error || '未收到转换成功回执');
        setMessage(job.statusText || '设备类型已写入');
      }
      const devices = await callBridge<DeviceTypeScan>('devicetype.scan', { steamvr });
      if (!Array.isArray(devices?.devices)) throw new Error('当前驱动桥未提供设备类型扫描');
      if (mounted.current) setScan(devices);
    } catch (e) {
      if (mounted.current) {
        setScan(null);
        setMessage(formatBridgeError(e));
      }
    } finally {
      inFlight.current = false;
      if (mounted.current) setBusy(false);
    }
  };

  return (
    <HCard className="space-y-2 p-3">
      <div className="flex items-center justify-between">
        <h3 className="text-sm font-semibold">有线设备类型转换</h3>
        <HButton size="xs" disabled={busy} onClick={() => void run()}>扫描 USB 设备</HButton>
      </div>
      {scan && !scan.devices.length && <p className="text-xs">未发现有线 Lighthouse 设备</p>}
      {scan?.devices.map((device) => (
        <div className="flex items-center justify-between gap-2 text-xs" key={device.serial}>
          <span>{device.modelName} · {device.serial}</span>
          {!device.error && (device.kind === 'controller' || device.kind === 'tracker') ? (
            <HButton size="xs" disabled={busy}
              onClick={() => setPending({ device, kind: device.kind === 'tracker' ? 'controller' : 'tracker' })}>
              改为{kindName(device.kind === 'tracker' ? 'controller' : 'tracker')}
            </HButton>
          ) : <span>{device.error || '此设备类型不能转换'}</span>}
        </div>
      ))}
      {message && <p role="status" className="text-xs">{message}</p>}
      <HConfirmDialog open={Boolean(pending)} title="更改设备类型" confirmLabel="备份并转换"
        description={pending ? `将 ${pending.device.modelName}（${pending.device.serial}）改为${kindName(pending.kind)}。原配置将备份到 ${scan?.backupDir}。` : ''}
        onClose={() => setPending(null)} onConfirm={() => { if (pending) void run(pending); }} />
    </HCard>
  );
}
