import { msg, tr } from '../i18n';
import type { OtaItem } from '../lib/otaBatch';

const phaseNames = { tracker: '追踪器和手柄', repeater: '无线中继器', receiver: 'USB 接收器' };
const version = (v: number) => v ? '0x' + v.toString(16).toUpperCase() : '版本未知';

export function OtaBatchList({ items }: { items: OtaItem[] }) {
  if (!items.length) return <p className="glass-well rounded-xl p-4 text-sm text-zinc-700 dark:text-zinc-300">{tr('当前没有可升级的在线设备。请打开追踪器或手柄，等配对结束后再刷新设备列表。')}</p>;
  return <div className="glass-well space-y-3 rounded-xl p-3.5 text-zinc-900 dark:text-zinc-100">
    {(['tracker', 'repeater', 'receiver'] as const).map(kind => {
      const group = items.filter(item => item.kind === kind);
      if (!group.length) return null;
      return <section key={kind}>
        <h4 className="mb-1 text-xs font-semibold text-zinc-700 dark:text-zinc-200">{tr(phaseNames[kind])} · {msg('共 {0} 台', group.length)}</h4>
        <ul className="divide-y divide-zinc-400/15">{group.map(item => <li
          key={[item.kind, item.serial, item.kind === 'tracker' ? item.slot : item.kind === 'repeater' ? item.satId : ''].join(':')}
          className="flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5 py-1.5 text-xs">
          <div className="min-w-0"><div className="break-all font-medium">{tr(item.label)}</div>
            {item.kind !== 'receiver' && <span className="break-all font-mono text-[11px] text-zinc-600 dark:text-zinc-400">{item.serial} · {tr(item.kind === 'tracker' ? 'S' + item.slot : '中继槽 ' + item.satId)}</span>}
          </div>
          <span className="font-mono text-[11px] text-zinc-600 dark:text-zinc-400">{tr(item.versionNote || (item.next ? version(item.current) + ' → ' + version(item.next) : '开始前将核对固件版本'))}</span>
        </li>)}</ul>
      </section>;
    })}
    <p className="text-[11px] leading-relaxed text-zinc-600 dark:text-zinc-400">{tr('按列表顺序逐台刷写。若设备配对有变、连接断开或写入失败，将停止升级后续设备。请留意结果中需要重新开机的设备。')}</p>
  </div>;
}
