import type { OtaItem } from '../lib/otaBatch';

const phaseNames = { tracker: 'TK 无线电', repeater: '无线中继棒', receiver: 'USB 接收器' };
const version = (v: number) => v ? '0x' + v.toString(16).toUpperCase() : '读取中';

export function OtaBatchList({ items }: { items: OtaItem[] }) {
  if (!items.length) return <p className="glass-well rounded-xl p-4 text-sm text-zinc-700 dark:text-zinc-300">当前没有可升级的在线设备。请打开 TK 并结束配对，再刷新设备列表。</p>;
  return <div className="glass-well space-y-3 rounded-xl p-3.5 text-zinc-900 dark:text-zinc-100">
    {(['tracker', 'repeater', 'receiver'] as const).map(kind => {
      const group = items.filter(item => item.kind === kind);
      if (!group.length) return null;
      return <section key={kind}>
        <h4 className="mb-1 text-xs font-semibold text-zinc-700 dark:text-zinc-200">{phaseNames[kind]} · {group.length} 台</h4>
        <ul className="divide-y divide-zinc-400/15">{group.map(item => <li
          key={[item.kind, item.serial, item.kind === 'tracker' ? item.slot : item.kind === 'repeater' ? item.satId : ''].join(':')}
          className="flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5 py-1.5 text-xs">
          <div className="min-w-0"><div className="break-all font-medium">{item.label}</div>
            {item.kind !== 'receiver' && <span className="break-all font-mono text-[11px] text-zinc-600 dark:text-zinc-400">{item.serial} · {item.kind === 'tracker' ? 'S' + item.slot : '中继槽 ' + item.satId}</span>}
          </div>
          <span className="font-mono text-[11px] text-zinc-600 dark:text-zinc-400">{item.versionNote || (item.next ? version(item.current) + ' → ' + version(item.next) : '将核对配套固件版本')}</span>
        </li>)}</ul>
      </section>;
    })}
    <p className="text-[11px] leading-relaxed text-zinc-600 dark:text-zinc-400">按列表顺序逐台刷写。绑定变化、设备掉线或写入失败时，后续设备会停止升级。</p>
  </div>;
}
