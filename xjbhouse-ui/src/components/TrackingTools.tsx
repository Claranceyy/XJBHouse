import React, { useState, useEffect, useRef } from 'react';
import { Dialog, DialogBackdrop, DialogPanel, DialogTitle } from '@headlessui/react';
import { tr } from '../i18n';
import { HBadge, HButton } from './ui';
import { openDiagnosticBundle, sendTelemetryCmd } from '../backend';
import { getHeadsetProfile, canCalibrateHeadset, type TelemetryState } from '../types';
import type { Health } from '../lib/trackingMonitor';
import { ArrowPathIcon } from '@heroicons/react/20/solid';

type Toast = (message: string, error?: boolean) => void;
export function ToolDialog({
  title,
  close,
  children,
}: {
  title: string;
  close: () => void;
  children: React.ReactNode;
}) {
  return (
    <Dialog open onClose={close} className="fixed inset-0 z-[200]">
      <DialogBackdrop className="fixed inset-0 bg-black/45 backdrop-blur-sm" />
      <div className="fixed inset-0 flex items-center justify-center p-5">
        <DialogPanel className="glass-modal max-h-[86vh] w-full max-w-xl space-y-4 overflow-y-auto rounded-2xl p-5 text-sm text-zinc-900 shadow-xl dark:text-zinc-100">
          <DialogTitle className="text-base font-bold">{tr(title)}</DialogTitle>
          {children}
        </DialogPanel>
      </div>
    </Dialog>
  );
}

const operations = { current: '仅重学当前房间', all: '清除全部房间', restore: '恢复上次备份' };
type Operation = keyof typeof operations;
export function RoomReset({ live, toast }: { live: TelemetryState | null; toast: Toast }) {
  const profile = getHeadsetProfile(live);
  const bound = canCalibrateHeadset(profile);
  const moved = profile?.moved ?? live?.settings?.roomMovement?.moved;
  const [dialog, setDialog] = useState<{ room: string; action: Operation; token?: string } | null>(null);
  useEffect(() => { setDialog(null); }, [profile?.token, profile?.connected]);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  const room = live?.room?.id || '';
  const supported = live?.settings?.roomLayout === true;
  const ok =
    !!dialog && bound && dialog.token === profile?.token && supported && !busy && (dialog.action !== 'current' || (!!room && dialog.room === room));
  async function commit() {
    if (!ok || !dialog) return;
    setFailure('');
    setBusy(true);
    try {
      await sendTelemetryCmd({ cmd: 'roomLayout', action: dialog.action, room: dialog.room, profileToken: dialog.token }, true);
      toast(dialog.action === 'restore' ? tr('已恢复房间布局') : tr('已重置基站布局'));
      setDialog(null);
    } catch (e) {
      const reason = String(e);
      setFailure(/No room backup|backup has no rooms/.test(reason) ? tr('暂无可用的房间备份') : reason);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <HButton
        variant={moved ? 'amber' : 'secondary'}
        size="sm"
        disabled={!live || !bound || busy}
        onClick={() => {
          setFailure('');
          setDialog({ room, action: 'current', token: profile?.token });
        }}
      >
        <ArrowPathIcon className="size-3.5" />
        {tr(moved ? '检查并重学' : '重置基站布局')}
      </HButton>
      {dialog && (
        <ToolDialog title="重置基站布局" close={() => !busy && setDialog(null)}>
          {!supported ? (
            <p>{tr('当前驱动不支持安全重置。请先更新驱动并重启 SteamVR。')}</p>
          ) : (
            <>
              {profile && <p className="break-words">
                {tr('仅影响本头显')} · {profile.name} <span className="font-mono">{profile.id}</span>
              </p>}
              <div className="space-y-2">
                {(Object.keys(operations) as Operation[]).map((action) => (
                  <label
                    key={action}
                    className="glass-well flex cursor-pointer items-center gap-3 rounded-xl p-3"
                  >
                    <input
                      type="radio"
                      name="layout-action"
                      disabled={busy}
                      checked={action === dialog.action}
                      onChange={() => {
                        setFailure('');
                        setDialog({ ...dialog, action });
                      }}
                    />
                    <span className={action === 'all' ? 'text-rose-500' : ''}>{tr(action === 'all' && profile ? '清除此头显的全部房间' : operations[action])}</span>
                    {action === 'current' && (
                      <span className="ml-auto truncate font-mono text-xs">
                        {dialog.room || tr('暂无活动房间')}
                      </span>
                    )}
                  </label>
                ))}
              </div>
              <p className="text-xs leading-5 text-amber-700 dark:text-amber-300">
                {tr(
                  dialog.action === 'restore'
                    ? '恢复会用上次重置前的布局替换现有房间，追踪将短暂中断。'
                    : dialog.action === 'all'
                      ? '所有房间都需要重新定位。将备份现有布局并覆盖上次备份。'
                      : !ok && !busy
                        ? '当前房间不可用或已切换，请重新打开此窗口。'
                        : profile || moved
                          ? '确认后先备份，再重学当前房间。追踪可能短暂中断，无需重启 SteamVR。'
                          : '仅重学选中的房间，追踪将短暂中断。现有布局将自动备份。',
                )}
              </p>
            </>
          )}
          {failure && (
            <p role="alert" className="break-words text-xs text-rose-500">
              {failure}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <HButton variant="secondary" disabled={busy} onClick={() => setDialog(null)}>
              {tr('取消')}
            </HButton>
            {supported && (
              <HButton variant="danger" disabled={!ok} onClick={commit}>
                {tr(dialog.action === 'all' && profile ? '清除此头显的全部房间' : operations[dialog.action])}
              </HButton>
            )}
          </div>
        </ToolDialog>
      )}
    </>
  );
}

export function readReport(s: TelemetryState['settings']) {
  const r = s?.report as Record<string, unknown> | undefined;
  return {
    busy: s?.reportBusy === true,
    count: typeof r?.count === 'number' ? r.count : null,
    path: typeof r?.path === 'string' ? r.path : '',
    error: typeof r?.error === 'string' ? r.error : '',
  };
}
export function useReportNotice(s: TelemetryState['settings'], toast: Toast) {
  const last = useRef<number | null>(null);
  const { count, error, path } = readReport(s);
  useEffect(() => {
    if (count !== null && last.current !== null && count > last.current) {
      if (error) toast(tr('报告保存失败') + ' · ' + error, true);
      else if (path) toast(tr('驱动报告已保存') + ' · ' + path.split(/[\\/]/).pop());
    }
    last.current = count;
  }, [count, error, path, toast]);
}
export function DriverReport({ settings, toast }: { settings: TelemetryState['settings']; toast: Toast }) {
  const { busy, count, path, error } = readReport(settings);
  if (busy)
    return (
      <span role="status" className="text-xs text-zinc-800 dark:text-zinc-200">
        {tr('正在生成报告…')}
      </span>
    );
  if (count === null || !count) return null;
  if (error)
    return (
      <span role="alert" title={error} className="max-w-full break-all text-xs text-rose-500">
        {tr('报告保存失败')} · {error}
      </span>
    );
  if (!path) return null;
  const file = path.split(/[\\/]/).pop()!;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs">
      <span className="max-w-72 truncate text-zinc-800 dark:text-zinc-200" title={path}>
        {file}
      </span>
      <HButton
        size="xs"
        variant="secondary"
        onClick={() => void openDiagnosticBundle(file).catch((e) => toast(String(e), true))}
      >
        {tr('打开所在文件夹')}
      </HButton>
    </div>
  );
}

export function TrackerHealth({ rows, names }: { rows: Health[]; names: ReadonlyMap<string, string> }) {
  const [open, setOpen] = useState(false);
  const worst = rows.find((r) => r.score !== null)?.score;
  return (
    <>
      <HButton size="sm" variant="secondary" onClick={() => setOpen(true)}>
        {tr('追踪健康')}
        {worst != null && <HBadge tone={worst < 70 ? 'amber' : 'emerald'}>{worst}</HBadge>}
      </HButton>
      {open && (
        <ToolDialog title="追踪器健康评分" close={() => setOpen(false)}>
          <p className="text-xs text-zinc-500 dark:text-zinc-400">
            {tr('最近 60 秒，低分优先。光学可见率占 50%，丢包和断流各占 20%，电量占 10%。缺失数据不计分。')}
          </p>
          {!rows.length ? (
            <p>{tr('等待追踪器数据')}</p>
          ) : (
            <div className="space-y-2">
              {rows.map((r) => (
                <div key={r.serial} className="glass-well rounded-xl p-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate font-mono text-xs">
                      {names.get(r.serial) ? names.get(r.serial) + ' · ' : ''}
                      {r.serial}
                    </span>
                    <strong
                      className={
                        r.score === null
                          ? 'text-zinc-500'
                          : r.score >= 85
                            ? 'text-emerald-500'
                            : r.score >= 65
                              ? 'text-amber-500'
                              : 'text-rose-500'
                      }
                    >
                      {!r.online ? tr('离线') : r.score === null ? tr('采样中') : r.score + ' / 100'}
                    </strong>
                  </div>
                  <div className="mt-2 grid grid-cols-4 gap-2 text-xs tabular-nums">
                    <span>
                      {tr('光学可见')} {r.optical === null ? '—' : Math.round(r.optical) + '%'}
                    </span>
                    <span>
                      {tr('丢包')} {r.loss === null ? '—' : r.loss.toFixed(1) + '%'}
                    </span>
                    <span>
                      {tr('断流')} {r.gaps}
                    </span>
                    <span>
                      {tr('电量')} {r.battery === null ? '—' : r.battery + '%'}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          )}
          <p className="text-xs text-zinc-500 dark:text-zinc-400">
            {tr('断流按追踪丢失或连接中断的次数估算。评分仅供排查，不能判断硬件故障。')}
          </p>
          <div className="flex justify-end">
            <HButton onClick={() => setOpen(false)}>{tr('关闭')}</HButton>
          </div>
        </ToolDialog>
      )}
    </>
  );
}
