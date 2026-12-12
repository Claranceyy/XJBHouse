import { tr, msg } from '../i18n';
import React, { useState } from 'react';

export interface UnassignedDeviceItem {
  key: string;
  label: string;
  battery: number | null;
}

const pageSize = 5;

export function UnassignedDevices({
  items,
  selected,
  draggingKey = null,
  hint,
  onSelect,
  onItemPointerDown,
}: {
  items: UnassignedDeviceItem[];
  selected?: string;
  draggingKey?: string | null;
  hint?: string;
  onSelect: (key: string) => void;
  onItemPointerDown?: (item: UnassignedDeviceItem, e: React.PointerEvent) => void;
}) {
  const [page, setPage] = useState(0);
  if (!items.length) return null;
  const pages = Math.ceil(items.length / pageSize);
  const current = Math.min(page, pages - 1);
  return (
    <div className="glass-well mt-2 flex shrink-0 items-center gap-1.5 rounded-xl border-amber-400/25 px-2.5 py-1.5">
      <span className="shrink-0 text-xs font-bold text-amber-300">{tr('未装备 (')}{items.length})</span>
      <div className="flex min-w-0 flex-1 items-center gap-1.5">
        {items.slice(current * pageSize, (current + 1) * pageSize).map((item) => {
          const isDragging = draggingKey === item.key;
          return (
            <button
              key={item.key}
              type="button"
              title={msg('{0}（按住拖拽至身体槽位）', tr(item.label))}
              aria-pressed={selected === item.key}
              style={{ touchAction: 'none' }}
              onDragStart={(e) => e.preventDefault()}
              onPointerDown={onItemPointerDown ? (e) => onItemPointerDown(item, e) : undefined}
              onClick={() => onSelect(item.key)}
              className={`inline-flex min-w-0 max-w-[165px] flex-1 items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-semibold transition-all ${
                onItemPointerDown ? 'cursor-grab active:cursor-grabbing' : 'cursor-pointer'
              } ${
                isDragging
                  ? 'opacity-45 ring-1 ring-amber-400/60 bg-amber-500/15 text-amber-200'
                  : selected === item.key
                    ? 'xjb-chip-active'
                    : 'bg-white/[0.06] text-zinc-200 hover:bg-white/[0.12]'
              }`}
            >
              {onItemPointerDown && (
                <span aria-hidden="true" className="shrink-0 font-mono text-[10px] leading-none text-zinc-400">
                  ⋮⋮
                </span>
              )}
              <span className="truncate">{tr(item.label)}</span>
              <span className="shrink-0 font-mono text-[11px] text-emerald-400">
                {tr(item.battery !== null ? `${item.battery}%` : '在线')}
              </span>
            </button>
          );
        })}
      </div>
      {hint && pages <= 1 && (
        <span className="hidden shrink-0 text-[11px] text-zinc-400 xl:inline">{tr(hint)}</span>
      )}
      {pages > 1 && (
        <nav aria-label={tr('未装备设备翻页')} className="flex shrink-0 items-center gap-1 text-sm">
          <button
            type="button"
            aria-label={tr('上一页设备')}
            disabled={current === 0}
            className="rounded px-2 py-1 disabled:opacity-35"
            onClick={() => setPage(current - 1)}
          >
            ‹
          </button>
          <span aria-live="polite" className="text-xs tabular-nums">
            {current + 1}/{pages}
          </span>
          <button
            type="button"
            aria-label={tr('下一页设备')}
            disabled={current === pages - 1}
            className="rounded px-2 py-1 disabled:opacity-35"
            onClick={() => setPage(current + 1)}
          >
            ›
          </button>
        </nav>
      )}
    </div>
  );
}
