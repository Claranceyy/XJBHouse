import { tr, msg, useLocale } from '../i18n';
import { memo, useState } from 'react';
import {
  autoUpdate,
  flip,
  FloatingPortal,
  offset,
  shift,
  useDelayGroup,
  useDismiss,
  useFloating,
  useFocus,
  useHover,
  useInteractions,
  useRole,
} from '@floating-ui/react';
import { QuestionMarkCircleIcon } from '@heroicons/react/20/solid';

/** Keep the help trigger separate from the label and its clickable control. */
export const ControlHelp = memo(function ControlHelp({ label, text }: { label: string; text: string }) {
  useLocale();
  const [open, setOpen] = useState(false);
  const { refs, floatingStyles, context } = useFloating({
    open,
    onOpenChange: setOpen,
    placement: 'top',
    strategy: 'fixed',
    middleware: [offset(6), flip({ padding: 10 }), shift({ padding: 10 })],
    whileElementsMounted: autoUpdate,
  });
  const { delay } = useDelayGroup(context);
  const { getReferenceProps, getFloatingProps } = useInteractions([
    useHover(context, { delay }),
    useFocus(context),
    useDismiss(context, { ancestorScroll: true, bubbles: { escapeKey: false } }),
    useRole(context, { role: 'tooltip' }),
  ]);

  return (
    <>
      <button
        ref={refs.setReference}
        type="button"
        aria-label={msg('{0}说明', tr(label))}
        className="inline-flex size-5 shrink-0 cursor-help items-center justify-center rounded-full text-zinc-500 hover:text-zinc-900 focus-visible:outline-2 focus-visible:outline-offset-1 dark:text-zinc-400 dark:hover:text-white"
        {...getReferenceProps({
          onPointerDown: (event) => event.stopPropagation(),
          onClick: (event) => event.stopPropagation(),
        })}
      >
        <QuestionMarkCircleIcon className="size-4" aria-hidden="true" />
      </button>
      {open && (
        <FloatingPortal>
          <div
            ref={refs.setFloating}
            style={floatingStyles}
            className="z-[200] w-max max-w-[min(19rem,calc(100vw-20px))] rounded-lg border border-zinc-200 bg-white px-3 py-2 text-[13px] leading-relaxed font-normal break-words text-zinc-800 shadow-lg dark:border-white/15 dark:bg-zinc-800 dark:text-zinc-100"
            {...getFloatingProps()}
          >
            {tr(text)}
          </div>
        </FloatingPortal>
      )}
    </>
  );
});
