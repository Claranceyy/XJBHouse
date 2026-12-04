import React from 'react';
import { Dialog, DialogBackdrop, DialogPanel, DialogTitle } from '@headlessui/react';
import {
  ArrowPathIcon,
  ExclamationTriangleIcon,
  ShieldExclamationIcon,
  XMarkIcon,
} from '@heroicons/react/20/solid';
import type { DeviceMismatchError } from '../types';
import { HBadge, HButton } from './ui';

export function DeviceMismatchDialog({
  mismatch,
  refreshing = false,
  onRefresh,
  onClose,
}: {
  mismatch: DeviceMismatchError | null;
  refreshing?: boolean;
  onRefresh: () => void;
  onClose: () => void;
}) {
  const open = mismatch !== null;

  return (
    <Dialog
      open={open}
      onClose={onClose}
      className={`fixed inset-0 z-[60] ${open ? '' : 'pointer-events-none'}`}
    >
      <DialogBackdrop
        className={`fixed inset-0 bg-zinc-950/55 backdrop-blur-sm data-closed:pointer-events-none dark:bg-black/75 ${
          open ? '' : 'pointer-events-none'
        }`}
      />

      <div
        className={`fixed inset-0 z-[60] flex items-center justify-center p-4 ${
          open ? '' : 'pointer-events-none'
        }`}
      >
        <DialogPanel className="w-full max-w-lg overflow-hidden rounded-2xl bg-white ring-1 ring-zinc-900/12 shadow-2xl dark:bg-zinc-950 dark:ring-white/14 dark:shadow-[0_24px_64px_rgba(0,0,0,0.85)]">
          {/* Top Rose Guard Accent Strip */}
          <div className="h-[3px] w-full bg-rose-500 dark:bg-rose-400" />

          {/* Header */}
          <div className="flex items-start justify-between gap-3 border-b border-zinc-900/[0.08] px-6 py-4 dark:border-white/10">
            <div className="flex items-start gap-3">
              <div className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-xl bg-rose-500/12 text-rose-600 ring-1 ring-inset ring-rose-500/25 dark:bg-rose-400/14 dark:text-rose-300 dark:ring-rose-400/25">
                <ShieldExclamationIcon className="size-5" />
              </div>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <DialogTitle className="text-[15px] font-bold tracking-tight text-zinc-900 dark:text-white">
                    写入已拒绝 · 设备型号不匹配
                  </DialogTitle>
                  <HBadge tone="rose" dot>
                    已中止写入
                  </HBadge>
                </div>
                <p className="mt-1 text-xs leading-relaxed text-zinc-600 dark:text-zinc-400">
                  写入前最终校验检测到实际硬件与列表记录不一致，未向设备写入任何数据。
                </p>
              </div>
            </div>

            <button
              type="button"
              aria-label="关闭提示"
              onClick={onClose}
              className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-lg text-zinc-500 transition-colors hover:bg-zinc-900/[0.06] hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-white"
            >
              <XMarkIcon className="size-4" />
            </button>
          </div>

          {/* Mismatch Details */}
          {mismatch && (
            <div className="space-y-4 px-6 py-5">
              <div className="space-y-3 rounded-xl bg-zinc-50 p-4 ring-1 ring-inset ring-zinc-900/[0.08] dark:bg-zinc-900/75 dark:ring-white/10">
                {mismatch.target && (
                  <div className="flex items-center justify-between gap-3 border-b border-zinc-900/[0.07] pb-2.5 text-xs dark:border-white/8">
                    <span className="shrink-0 font-medium text-zinc-500 dark:text-zinc-400">
                      目标设备 / 接口
                    </span>
                    <span className="truncate font-mono font-semibold text-zinc-900 dark:text-white">
                      {mismatch.target}
                    </span>
                  </div>
                )}

                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  <div className="rounded-lg bg-white p-3 ring-1 ring-inset ring-zinc-900/[0.08] dark:bg-zinc-950/80 dark:ring-white/10">
                    <div className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400">
                      界面预期型号
                    </div>
                    <div className="mt-1 break-words font-mono text-xs font-semibold text-zinc-900 dark:text-zinc-100">
                      {mismatch.expectedModel || '未指定'}
                    </div>
                  </div>

                  <div className="rounded-lg bg-rose-500/[0.07] p-3 ring-1 ring-inset ring-rose-500/22 dark:bg-rose-400/[0.08] dark:ring-rose-400/24">
                    <div className="text-[11px] font-medium text-rose-700 dark:text-rose-300">
                      写入前实测结果
                    </div>
                    <div className="mt-1 break-words font-mono text-xs font-semibold text-rose-900 dark:text-rose-100">
                      {mismatch.actualModel || '未检测到匹配设备'}
                    </div>
                  </div>
                </div>

                <div className="rounded-lg bg-white/75 px-3 py-2.5 text-xs leading-relaxed text-zinc-700 ring-1 ring-inset ring-zinc-900/[0.06] dark:bg-white/[0.03] dark:text-zinc-300 dark:ring-white/8">
                  <span className="font-semibold text-zinc-900 dark:text-white">拦截原因：</span>
                  {mismatch.reason}
                </div>
              </div>

              <div className="flex items-start gap-2.5 rounded-xl bg-amber-500/[0.08] px-3.5 py-2.5 text-xs leading-relaxed text-amber-900 ring-1 ring-inset ring-amber-500/22 dark:bg-amber-400/[0.07] dark:text-amber-200 dark:ring-amber-300/20">
                <ExclamationTriangleIcon className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-300" />
                <span>
                  请确认当前接入的硬件型号及所选板型一致，点击下方「立即刷新设备列表」重新扫描后再执行写入。
                </span>
              </div>
            </div>
          )}

          {/* Footer */}
          <div className="flex items-center justify-end gap-2 border-t border-zinc-900/[0.08] bg-zinc-50 px-6 py-3.5 dark:border-white/10 dark:bg-zinc-900/80">
            <HButton variant="secondary" size="sm" onClick={onClose}>
              关闭
            </HButton>
            <HButton
              variant="primary"
              size="sm"
              disabled={refreshing}
              onClick={onRefresh}
            >
              <ArrowPathIcon className={`size-3.5 ${refreshing ? 'animate-spin' : ''}`} />
              {refreshing ? '正在刷新...' : '立即刷新设备列表'}
            </HButton>
          </div>
        </DialogPanel>
      </div>
    </Dialog>
  );
}
