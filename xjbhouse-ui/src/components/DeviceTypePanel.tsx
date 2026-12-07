import { useEffect, useRef, useState } from 'react';
import { callBridge, formatBridgeError } from '../backend';
import type { DeviceTypeEntry, DeviceTypeScan, InstallerStatus, JobStatus } from '../types';
import { HButton, HCard, HConfirmDialog } from './ui';

type Target = { device: DeviceTypeEntry; kind: 'tracker' | 'controller' };
const kindName = (kind: string) => kind === 'tracker' ? '追踪器' : '手柄';

const MAX_JOB_POLL_ERRORS = 10;
const MAX_JOB_POLL_IDLE = 12;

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

  const ensureRuntimesClosed = async () => {
    const st = await callBridge<InstallerStatus>('installer.status', steamvr ? { steamvr } : {});
    const running = st?.runningRuntimes ?? [];
    if (running.length === 0) return;
    if (mounted.current) {
      setMessage(`正在关闭 Steam / SteamVR (${running.join(', ')})...`);
    }
    await callBridge('runtimes.close', {});
    await new Promise((resolve) => setTimeout(resolve, 350));
    const recheck = await callBridge<InstallerStatus>('installer.status', steamvr ? { steamvr } : {});
    const still = recheck?.runningRuntimes ?? [];
    if (still.length > 0) {
      throw new Error(`部分进程未能自动关闭 (${still.join(', ')})，请手动退出 Steam 与 SteamVR 后再试`);
    }
  };

  const run = async (target?: Target) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    onFlashBusyChangeRef.current?.(true);
    setPending(null);
    setMessage('');
    try {
      await ensureRuntimesClosed();
      if (!mounted.current) return;
      if (target) {
        const { device, kind } = target;
        let job = await callBridge<JobStatus>('devicetype.convert', {
          steamvr, serial: device.serial, pid: device.pid,
          expectedHwid: device.hwid, expectedModelName: device.modelName, to: kind,
        });
        if (!job || typeof job !== 'object') {
          throw new Error('未收到设备类型转换任务状态');
        }
        let consecutiveErrors = 0;
        let consecutiveIdle = 0;
        while (mounted.current) {
          if (!job.running && job.finished) break;
          if (job.statusText) setMessage(job.statusText);
          if (!job.running && !job.finished) {
            consecutiveIdle += 1;
            if (consecutiveIdle >= MAX_JOB_POLL_IDLE) {
              throw new Error('转换状态异常：后台任务未在运行且未完成');
            }
          } else {
            consecutiveIdle = 0;
          }
          await new Promise((resolve) => setTimeout(resolve, 300));
          if (!mounted.current) return;
          try {
            const next = await callBridge<JobStatus>('job.status');
            if (!mounted.current) return;
            if (!next || typeof next !== 'object') {
              consecutiveErrors += 1;
              if (consecutiveErrors >= MAX_JOB_POLL_ERRORS) {
                throw new Error('连续无法获取设备类型转换状态，请重试');
              }
              continue;
            }
            consecutiveErrors = 0;
            job = next;
          } catch (pollErr) {
            if (!mounted.current) return;
            consecutiveErrors += 1;
            if (consecutiveErrors >= MAX_JOB_POLL_ERRORS) {
              throw pollErr;
            }
          }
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
      onFlashBusyChangeRef.current?.(false);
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
