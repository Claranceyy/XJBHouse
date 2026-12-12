import { joinNames, msg, tr } from '../i18n';
import { useEffect, useRef, useState } from 'react';
import { callBridge, hardwareJobs } from '../backend';
import {
  planUpdate, updatePrompt, verifyUpdatePlan,
  type UpdateAction, type UpdateConfirmation, type UpdatePlan,
} from '../lib/updateConfirmation';
import type { InstallerStatus, JobStatus } from '../types';
import { HConfirmDialog } from './ui';

async function readStatus() {
  if (hardwareJobs.busy || (await callBridge<JobStatus>('job.status'))?.running !== false) {
    throw new Error('正在刷写或无法确认硬件任务状态，请等待完成后重试');
  }
  return callBridge<InstallerStatus>('installer.status');
}

export function useUpdateConfirmation() {
  const [plan, setPlan] = useState<UpdatePlan | null>(null);
  const [open, setOpen] = useState(false);
  const pending = useRef<((accepted: boolean) => void) | null>(null);
  const busy = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      pending.current?.(false);
    };
  }, []);

  async function ask(action: UpdateAction, version = ''): Promise<UpdateConfirmation | null> {
    if (busy.current) return null;
    busy.current = true;
    try {
      const snapshot = planUpdate(action, version, await readStatus());
      if (!mounted.current || (action === 'close' && !snapshot.approvedRuntimes.length)) return null;
      setPlan(snapshot);
      setOpen(true);
      const accepted = await new Promise<boolean>(resolve => { pending.current = resolve; });
      if (!accepted || !mounted.current) return null;
      const status = await readStatus();
      return mounted.current ? verifyUpdatePlan(snapshot, status) : null;
    } finally {
      pending.current = null;
      busy.current = false;
    }
  }

  const text = plan && updatePrompt(plan);
  const dialog = text && (
    <HConfirmDialog
      open={open}
      title={tr(text.title)}
      danger={Boolean(text.warning)}
      description={
        <>
          {text.warning && (
            <span className="mb-2 block break-words font-semibold text-red-700 dark:text-red-300">
              {tr(text.warning)}
            </span>
          )}
          {plan && plan.names.length > 0 && (
            <span className="mb-2 block break-words">{msg('将关闭以下程序 {0}。', joinNames(plan.names))}</span>
          )}
          {text.recovery && <span className="mb-2 block">{tr(text.recovery)}</span>}
          {tr(text.scope)}
          {plan?.action !== 'close' && (
            <span className="mt-2 block">{tr('本次不会刷写设备固件。选「稍后更新」后，请在方便时手动更新。')}</span>
          )}
        </>
      }
      confirmLabel={text.confirmLabel}
      cancelLabel={text.cancelLabel}
      onConfirm={() => pending.current?.(true)}
      onClose={() => {
        pending.current?.(false);
        setOpen(false);
      }}
    />
  );

  return { ask, dialog };
}
