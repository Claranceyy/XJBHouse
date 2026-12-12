import { tr } from '../i18n';
import { useEffect, useRef, useState } from 'react';
import { callBridge, formatBridgeError, hardwareJobs } from '../backend';
import { JOB_BUSY } from '../lib/jobObserver';
import type { DeviceTypeEntry, DeviceTypeScan, InstallerStatus, JobStatus } from '../types';
import { HButton, HCard, HConfirmDialog } from './ui';

type Target = { device: DeviceTypeEntry; kind: 'tracker' | 'controller' };
const kindName = (kind: string) => kind === 'tracker' ? '追踪器' : '手柄';

export function DeviceTypePanel({
  steamvr,
  onFlashBusyChange,
}: {
  steamvr?: string;
  onFlashBusyChange?: (busy: boolean) => void;
}) {
  const [scan, setScan] = useState<DeviceTypeScan | null>(null);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<Target | null>(null);
  const [message, setMessage] = useState('');
  const mounted = useRef(false);
  const inFlight = useRef(false);
  const onFlashBusyChangeRef = useRef(onFlashBusyChange);
  onFlashBusyChangeRef.current = onFlashBusyChange;
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      onFlashBusyChangeRef.current?.(false);
    };
  }, []);

  const checkRuntimesClosed = async () => {
    const st = await callBridge<InstallerStatus>('installer.status', steamvr ? { steamvr } : {});
    const running = st?.runningRuntimes;
    if (!Array.isArray(running)) {
      throw new Error('无法确认 Steam 和 SteamVR 是否已退出，已停止操作。请刷新后重试。');
    }
    if (running.length > 0) {
      throw new Error('扫描或转换前，请先退出这些程序。' + running.join('、'));
    }
  };

  const run = async (target?: Target) => {
    if (inFlight.current) return;
    if (hardwareJobs.busy) {
      setPending(null);
      setMessage(JOB_BUSY);
      return;
    }
    inFlight.current = true;
    setBusy(true);
    onFlashBusyChangeRef.current?.(true);
    setPending(null);
    setMessage('');
    let conversionResult = '';
    try {
      await checkRuntimesClosed();
      if (!mounted.current) return;
      if (target) {
        const { device, kind } = target;
        const job = await hardwareJobs.run(
          () => callBridge<JobStatus>('devicetype.convert', {
            steamvr, serial: device.serial, pid: device.pid,
            expectedHwid: device.hwid, expectedModelName: device.modelName, to: kind,
          }),
          (progress) => {
            if (mounted.current) setMessage(progress.statusText || '正在转换设备类型…');
          },
        );
        if (!mounted.current) return;
        if (!job.finished || !job.ok) throw new Error(job.error || '无法确认转换是否成功，请重新扫描设备并核对类型');
        conversionResult = job.statusText || '设备类型已写入';
        setMessage(conversionResult);
        // The follow-up scan acquires its own native lease. Recheck after the job finishes.
        await checkRuntimesClosed();
        if (!mounted.current) return;
      }
      const devices = await callBridge<DeviceTypeScan>('devicetype.scan', { steamvr });
      if (!Array.isArray(devices?.devices)) throw new Error('无法扫描设备类型，请检查 XJBHouse 是否已完整解压');
      if (mounted.current) setScan(devices);
    } catch (e) {
      if (mounted.current) {
        setScan(null);
        setMessage((conversionResult ? conversionResult + '。重新扫描未完成。' : '') + formatBridgeError(e));
      }
    } finally {
      inFlight.current = false;
      onFlashBusyChangeRef.current?.(false);
      if (mounted.current) setBusy(false);
    }
  };

  return (
    <HCard className="space-y-2 p-3">
      <div className="flex items-center justify-between">
        <h3 className="text-sm font-semibold">{tr('有线设备类型转换')}</h3>
        <HButton size="xs" disabled={busy} onClick={() => void run()}>{tr('扫描 USB 设备')}</HButton>
      </div>
      {scan && !scan.devices.length && <p className="text-xs">{tr('未发现有线 Lighthouse 设备')}</p>}
      {scan?.devices.map((device) => (
        <div className="flex items-center justify-between gap-2 text-xs" key={device.serial}>
          <span>{device.modelName} · {device.serial}</span>
          {!device.error && (device.kind === 'controller' || device.kind === 'tracker') ? (
            <HButton size="xs" disabled={busy}
              onClick={() => setPending({ device, kind: device.kind === 'tracker' ? 'controller' : 'tracker' })}>
              {tr('改为')}{tr(kindName(device.kind === 'tracker' ? 'controller' : 'tracker'))}
            </HButton>
          ) : <span>{tr(device.error || '此设备类型不能转换')}</span>}
        </div>
      ))}
      {message && <p role="status" className="text-xs">{tr(message)}</p>}
      <HConfirmDialog open={Boolean(pending)} title={tr('更改设备类型')} confirmLabel="备份并转换"
        description={pending ? `将 ${pending.device.modelName}（${pending.device.serial}）改为${kindName(pending.kind)}。原配置将备份到 ${scan?.backupDir}。` : ''}
        onClose={() => setPending(null)} onConfirm={() => { if (pending) void run(pending); }} />
    </HCard>
  );
}
