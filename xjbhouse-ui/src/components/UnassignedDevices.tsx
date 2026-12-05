import { useState } from 'react';

interface Item {
  key: string;
  label: string;
  battery: number | null;
}

const pageSize = 5;

export function UnassignedDevices({ items, selected, onSelect }: {
  items: Item[];
  selected?: string;
  onSelect: (key: string) => void;
}) {
  const [page, setPage] = useState(0);
  if (!items.length) return null;
  const pages = Math.ceil(items.length / pageSize);
  const current = Math.min(page, pages - 1);
  return (
    <div className="glass-well mt-2 flex shrink-0 items-center gap-1.5 rounded-xl border-amber-400/25 px-2.5 py-1.5">
      <span className="shrink-0 text-xs font-bold text-amber-300">未装备 ({items.length})</span>
      <div className="flex min-w-0 flex-1 items-center gap-1.5">
        {items.slice(current * pageSize, (current + 1) * pageSize).map((item) => (
          <button key={item.key} type="button" title={item.label}
            aria-pressed={selected === item.key} onClick={() => onSelect(item.key)}
            className={`inline-flex min-w-0 max-w-[155px] flex-1 cursor-pointer items-center gap-1 rounded-lg px-2 py-1 text-xs font-semibold ${
              selected === item.key ? 'xjb-chip-active' : 'bg-white/[0.05] text-zinc-200 hover:bg-white/[0.10]'
            }`}>
            <span className="truncate">{item.label}</span>
            <span className="shrink-0 font-mono text-[11px] text-emerald-400">
              {item.battery !== null ? `${item.battery}%` : '在线'}
            </span>
          </button>
        ))}
      </div>
      {pages > 1 && (
        <nav aria-label="未装备设备翻页" className="flex shrink-0 items-center gap-1 text-sm">
          <button type="button" aria-label="上一页设备" disabled={current === 0}
            className="rounded px-2 py-1 disabled:opacity-35" onClick={() => setPage(current - 1)}>‹</button>
          <span aria-live="polite" className="text-xs tabular-nums">{current + 1}/{pages}</span>
          <button type="button" aria-label="下一页设备" disabled={current === pages - 1}
            className="rounded px-2 py-1 disabled:opacity-35" onClick={() => setPage(current + 1)}>›</button>
        </nav>
      )}
    </div>
  );
}
