import { useState } from 'react';
import { joinNames, msg, tr } from '../i18n';
import type { FirmwareWiredDevice, InstallerStatus, JobStatus } from '../types';
import { HConfirmDialog } from './ui';

export type GuideApproval = {
  method: string;
  params: Record<string, unknown>;
  status: InstallerStatus;
  runtimes: string[];
  approvedRuntimes: string[];
  syncDriverRoot: string | null;
  targets?: Pick<FirmwareWiredDevice, 'modelName' | 'serial'>[];
  gen1?: boolean;
};

function confirmAction(exit: boolean, close: boolean, sync: boolean) {
  if (exit) {
    if (close && sync) return tr('关闭、更新驱动并退出刷机模式');
    return close ? tr('关闭并退出刷机模式') : tr('更新驱动并退出刷机模式');
  }
  if (close && sync) return tr('关闭 Steam 和 SteamVR、更新驱动并刷写');
  if (close) return tr('强制关闭 Steam 和 SteamVR 并刷写');
  return sync ? tr('更新驱动并刷写') : tr('开始刷写');
}

export function GuideFlashConfirmation({ job, onClose, onConfirm }: {
  job: GuideApproval | null;
  onClose: () => void;
  onConfirm: (job: GuideApproval) => void;
}) {
  const exit = job?.method === 'firmware.exit_wired_bootloader';
  const runtimes = job?.runtimes ?? [];
  const close = runtimes.length > 0;
  const sync = !!job?.syncDriverRoot;
  const targets = job?.targets;
  const title = exit ? tr('退出刷机模式')
    : targets ? msg('确认刷写 {0} 台设备？', targets.length)
    : sync ? tr('刷写前将更新 XJB 定位驱动') : tr('刷写前将强制关闭 Steam 和 SteamVR');
  return (
    <HConfirmDialog
      open={!!job}
      title={title}
      description={<>
        {targets && (
          <span className="mb-3 block max-h-48 overflow-y-auto">
            {targets.map(t => (
              <span key={t.serial} className="flex flex-wrap justify-between gap-x-3 py-1 text-sm text-zinc-900 dark:text-zinc-100">
                <span>{t.modelName}</span>
                <span className="break-all font-mono">{t.serial}</span>
              </span>
            ))}
          </span>
        )}
        {close && <span className="block" title={joinNames(runtimes)}>
          {tr('将强制关闭 Steam 和 SteamVR，当前 VR 游戏将退出。请先保存进度。')}
        </span>}
        {sync && <span className="block">{tr('将先更新 XJB 定位驱动。')}</span>}
        {job?.gen1 && <span className="block">{tr('同型号 1.0 设备只连接一台，重启时也请勿拔线。')}</span>}
      </>}
      danger={close || !!targets}
      confirmLabel={confirmAction(exit, close, sync)}
      onClose={onClose}
      onConfirm={() => { if (job) onConfirm(job); }}
    />
  );
}

// Keep the status outside the step's scroll area, including during preflight.
export function GuideJobProgress({ job }: { job: JobStatus }) {
  const [expanded, setExpanded] = useState(false);
  const pct = Math.round(Math.min(1, Math.max(0, Number.isFinite(job.progress) ? job.progress : 0)) * 100);
  const logs = job.logs ?? [];
  const color = job.running ? 'text-zinc-900 dark:text-zinc-100'
    : job.wiredOutcome === 'pending' ? 'text-amber-700 dark:text-amber-300'
    : job.ok ? 'text-emerald-700 dark:text-emerald-300' : 'text-rose-700 dark:text-rose-300';
  return (
    <div className="shrink-0 space-y-2 border-t border-zinc-900/10 px-6 py-3 dark:border-white/10">
      <div className="flex items-center gap-3">
        <div role="status" className={`min-w-0 flex-1 max-h-24 overflow-y-auto break-words text-sm font-medium ${color}`}>
          {tr(job.error || job.statusText || (job.running ? '正在刷写固件...' : job.ok ? '刷写已完成' : '操作失败'))}
        </div>
        {job.running && <span className="font-mono text-sm tabular-nums text-zinc-800 dark:text-zinc-100">{pct}%</span>}
        {logs.length > 0 && (
          <button type="button" className="shrink-0 cursor-pointer rounded-md px-2 py-1 text-xs font-medium text-zinc-800 hover:bg-black/5 dark:text-zinc-100 dark:hover:bg-white/10"
            aria-expanded={expanded} onClick={() => setExpanded(v => !v)}>
            {tr(expanded ? '收起日志' : '日志')}
          </button>
        )}
      </div>
      {job.running && (
        <div role="progressbar" aria-label={tr(job.statusText)} aria-valuenow={pct}
          className="h-1.5 overflow-hidden rounded-full bg-zinc-900/10 dark:bg-white/10">
          <div className="xjb-progress-fill h-full w-full origin-left motion-reduce:transition-none"
            style={{ transform: `scaleX(${pct / 100})` }} />
        </div>
      )}
      {expanded && logs.length > 0 && (
        <div className="max-h-24 overflow-y-auto break-all font-mono text-xs text-zinc-700 dark:text-zinc-300">
          {logs.slice(-300).map((line, i) => <div key={i}>{line}</div>)}
        </div>
      )}
    </div>
  );
}
