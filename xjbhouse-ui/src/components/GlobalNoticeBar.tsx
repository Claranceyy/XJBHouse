import { tr } from '../i18n';
import { useEffect, useRef, useState } from 'react';
import {
  ArrowDownTrayIcon,
  ChevronDownIcon,
  ExclamationTriangleIcon,
  XMarkIcon,
} from '@heroicons/react/20/solid';
import { HButton } from './ui';

export type GlobalNoticeTone = 'amber' | 'rose' | 'sky';

export interface GlobalNoticeAction {
  label: string;
  variant?: 'primary' | 'amber' | 'danger' | 'secondary' | 'ghost';
  disabled?: boolean;
  onClick: () => void;
}

export interface GlobalNoticeItem {
  id: string;
  tone: GlobalNoticeTone;
  icon?: 'warning' | 'update';
  title: string;
  detail?: string;
  progress?: number;
  pulse?: boolean;
  primaryAction?: GlobalNoticeAction;
  secondaryAction?: GlobalNoticeAction;
  onDismiss?: () => void;
}

function containerToneClass(tone: GlobalNoticeTone): string {
  switch (tone) {
    case 'rose':
      return 'bg-rose-500/[0.12] ring-rose-600/28 dark:bg-rose-400/[0.11] dark:ring-rose-300/28';
    case 'sky':
      return 'bg-sky-500/[0.11] ring-sky-600/25 dark:bg-sky-400/[0.11] dark:ring-sky-300/25';
    case 'amber':
    default:
      return 'bg-amber-500/[0.12] ring-amber-600/28 dark:bg-amber-400/[0.11] dark:ring-amber-300/28';
  }
}

function iconToneClass(tone: GlobalNoticeTone): string {
  switch (tone) {
    case 'rose':
      return 'text-rose-600 dark:text-rose-300';
    case 'sky':
      return 'text-sky-700 dark:text-sky-300';
    case 'amber':
    default:
      return 'text-amber-700 dark:text-amber-300';
  }
}

function titleToneClass(tone: GlobalNoticeTone): string {
  switch (tone) {
    case 'rose':
      return 'text-rose-950 dark:text-rose-100';
    case 'sky':
      return 'text-sky-950 dark:text-sky-100';
    case 'amber':
    default:
      return 'text-amber-950 dark:text-amber-100';
  }
}

function detailToneClass(tone: GlobalNoticeTone): string {
  switch (tone) {
    case 'rose':
      return 'text-rose-900/80 dark:text-rose-200/80';
    case 'sky':
      return 'text-sky-900/80 dark:text-sky-200/80';
    case 'amber':
    default:
      return 'text-amber-900/80 dark:text-amber-200/80';
  }
}

function dismissBtnToneClass(tone: GlobalNoticeTone): string {
  switch (tone) {
    case 'rose':
      return 'text-rose-800/75 hover:bg-rose-500/15 hover:text-rose-950 dark:text-rose-200/75 dark:hover:bg-rose-300/15 dark:hover:text-rose-50';
    case 'sky':
      return 'text-sky-800/75 hover:bg-sky-500/15 hover:text-sky-950 dark:text-sky-200/75 dark:hover:bg-sky-300/15 dark:hover:text-sky-50';
    case 'amber':
    default:
      return 'text-amber-800/75 hover:bg-amber-500/15 hover:text-amber-950 dark:text-amber-200/75 dark:hover:bg-amber-300/15 dark:hover:text-amber-50';
  }
}

function NoticeIcon({ item }: { item: GlobalNoticeItem }) {
  const cls = `size-4 shrink-0 ${item.pulse ? 'animate-pulse ' : ''}${iconToneClass(item.tone)}`;
  if (item.icon === 'update') {
    return <ArrowDownTrayIcon className={cls} />;
  }
  return <ExclamationTriangleIcon className={cls} />;
}

export function GlobalNoticeBar({ items }: { items: GlobalNoticeItem[] }) {
  const [expanded, setExpanded] = useState(false);
  const lastItemsRef = useRef<GlobalNoticeItem[]>(items);

  if (items.length > 0) {
    lastItemsRef.current = items;
  }

  useEffect(() => {
    if (items.length <= 1 && expanded) {
      setExpanded(false);
    }
  }, [items.length, expanded]);

  const hasItems = items.length > 0;
  const displayItems = hasItems ? items : lastItemsRef.current;
  const top = displayItems[0];
  const extraItems = displayItems.slice(1);
  const extraCount = extraItems.length;
  const showDrawer = hasItems && expanded && extraCount > 0;

  return (
    <div
      aria-live="polite"
      aria-hidden={!hasItems}
      inert={!hasItems}
      data-open={hasItems ? 'true' : 'false'}
      className={`xjb-collapse relative z-20 shrink-0 px-6 ${
        hasItems ? 'mt-2.5' : 'pointer-events-none mt-0'
      }`}
    >
      <div className="min-h-0 overflow-hidden">
        {top && (
          <div
            role={top.tone === 'sky' || top.id === 'moved-bases' ? 'status' : 'alert'}
            className={`overflow-hidden rounded-xl text-xs ring-1 ring-inset transition-colors duration-200 ${containerToneClass(top.tone)}`}
          >
            {/* Primary Single-Line Row */}
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-3.5 py-2">
              <div className="flex min-w-0 flex-1 items-center gap-2.5">
                <NoticeIcon item={top} />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                    <span className={`font-semibold ${titleToneClass(top.tone)}`}>
                      {tr(top.title)}
                    </span>
                    {top.detail && (
                      <span className={`truncate text-[11px] ${detailToneClass(top.tone)}`}>
                        {tr(top.detail)}
                      </span>
                    )}
                  </div>
                  {typeof top.progress === 'number' && (
                    <div className="mt-1.5 h-1 w-full max-w-md overflow-hidden rounded-full bg-amber-950/15 dark:bg-white/15">
                      <div
                        className="h-full origin-left rounded-full bg-amber-600 transition-transform duration-200 dark:bg-amber-400"
                        style={{
                          transform: `scaleX(${Math.max(0.04, Math.min(1, top.progress))})`,
                        }}
                      />
                    </div>
                  )}
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                {extraCount > 0 && (
                  <button
                    type="button"
                    aria-expanded={showDrawer}
                    onClick={() => setExpanded((v) => !v)}
                    className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-zinc-900/12 bg-white/55 px-2 py-1 text-[11px] font-semibold text-zinc-800 transition-colors duration-150 hover:bg-white/80 dark:border-white/14 dark:bg-white/[0.07] dark:text-zinc-100 dark:hover:bg-white/[0.13]"
                  >
                    <span>{tr(showDrawer ? '收起其余' : `还有 ${extraCount} 条`)}</span>
                    <ChevronDownIcon
                      className={`size-3.5 transition-transform duration-200 ${
                        showDrawer ? 'rotate-180' : ''
                      }`}
                    />
                  </button>
                )}

                {top.primaryAction && (
                  <HButton
                    variant={top.primaryAction.variant ?? 'amber'}
                    size="xs"
                    disabled={top.primaryAction.disabled}
                    onClick={top.primaryAction.onClick}
                  >
                    {tr(top.primaryAction.label)}
                  </HButton>
                )}

                {top.secondaryAction && (
                  <HButton
                    variant={top.secondaryAction.variant ?? 'secondary'}
                    size="xs"
                    disabled={top.secondaryAction.disabled}
                    onClick={top.secondaryAction.onClick}
                  >
                    {tr(top.secondaryAction.label)}
                  </HButton>
                )}

                {top.onDismiss && (
                  <button
                    type="button"
                    aria-label={tr('暂时收起提示')}
                    title={tr('暂时收起至顶栏提醒胶囊')}
                    onClick={top.onDismiss}
                    className={`flex size-6 cursor-pointer items-center justify-center rounded-md transition-colors duration-150 ${dismissBtnToneClass(top.tone)}`}
                  >
                    <XMarkIcon className="size-3.5" />
                  </button>
                )}
              </div>
            </div>

            {/* Smooth Expandable Multi-Notice Drawer */}
            <div
              data-open={showDrawer ? 'true' : 'false'}
              className={`xjb-collapse ${showDrawer ? '' : 'pointer-events-none'}`}
            >
              <div className="min-h-0 overflow-hidden">
                {extraCount > 0 && (
                  <div className="divide-y divide-zinc-900/[0.07] border-t border-zinc-900/[0.08] bg-white/30 dark:divide-white/[0.07] dark:border-white/[0.09] dark:bg-black/20">
                    {extraItems.map((item) => (
                      <div
                        key={item.id}
                        className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-3.5 py-2"
                      >
                        <div className="flex min-w-0 flex-1 items-center gap-2.5">
                          <NoticeIcon item={item} />
                          <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
                            <span className="font-semibold text-zinc-900 dark:text-zinc-100">
                              {tr(item.title)}
                            </span>
                            {item.detail && (
                              <span className="truncate text-[11px] text-zinc-600 dark:text-zinc-400">
                                {tr(item.detail)}
                              </span>
                            )}
                          </div>
                        </div>

                        <div className="flex shrink-0 items-center gap-1.5">
                          {item.primaryAction && (
                            <HButton
                              variant={item.primaryAction.variant ?? 'amber'}
                              size="xs"
                              disabled={item.primaryAction.disabled}
                              onClick={item.primaryAction.onClick}
                            >
                              {tr(item.primaryAction.label)}
                            </HButton>
                          )}

                          {item.secondaryAction && (
                            <HButton
                              variant={item.secondaryAction.variant ?? 'secondary'}
                              size="xs"
                              disabled={item.secondaryAction.disabled}
                              onClick={item.secondaryAction.onClick}
                            >
                              {tr(item.secondaryAction.label)}
                            </HButton>
                          )}

                          {item.onDismiss && (
                            <button
                              type="button"
                              aria-label={tr('暂时收起提示')}
                              title={tr('暂时收起至顶栏提醒胶囊')}
                              onClick={item.onDismiss}
                              className="flex size-6 cursor-pointer items-center justify-center rounded-md text-zinc-500 transition-colors duration-150 hover:bg-zinc-900/10 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/10 dark:hover:text-white"
                            >
                              <XMarkIcon className="size-3.5" />
                            </button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
