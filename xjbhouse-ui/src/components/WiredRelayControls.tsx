import { tr } from '../i18n';
import { ControlHelp } from './ControlHelp';
import { useState } from 'react';
import { callBridge } from '../backend';
import type { BridgeDongle } from '../types';
import { HSelect, HSwitch } from './ui';

export function WiredRelayControls({ dongles, selected, pair, busy, setBusy, refresh, toast }: {
  dongles: BridgeDongle[];
  selected: BridgeDongle | undefined | null;
  pair: string[];
  busy: boolean;
  setBusy: (busy: boolean) => void;
  refresh: () => Promise<void>;
  toast: (message: string, error?: boolean) => void;
}) {
  const [choice, setChoice] = useState('');
  const enabled = pair.length === 2;
  const bothOnline = enabled && pair.every(s => dongles.some(d => d.open && d.serial === s));
  const candidates = dongles.filter(d => d.open && d.serial !== selected?.serial);
  const peer = candidates.find(d => d.serial === choice) ?? (candidates.length === 1 ? candidates[0] : undefined);
  let reason = '';
  if (!enabled) {
    if (!selected?.open || !candidates.length) reason = '需要两台 USB 接收器';
    else if (!peer) reason = '请选择协作接收器';
    else if (selected.pairing || peer.pairing) reason = '请先结束配对';
    else if ([selected, peer].some(d => (d.update?.ext ?? 0) < 3)) reason = '两台接收器均需扩展固件 v3 或更高版本';
    else if ([selected, peer].some(d => d.storedRole === 1 || (d.satMask & ~(d.autoMask ?? 0))))
      reason = '请先解除手动无线中继';
  }
  async function toggle(next: boolean) {
    if (busy || (next && (reason || !selected || !peer))) return;
    setBusy(true);
    try {
      await callBridge('dongles.set_wired_pair', { enabled: next, first: next ? selected?.serial : pair[0], second: next ? peer?.serial : pair[1] });
      await refresh();
    } catch (error) { toast(String(error), true); }
    finally { setBusy(false); }
  }
  return <div className="space-y-2">
    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
      <span className="inline-flex items-center gap-1 font-semibold">
        {tr('有线中继')}
        <ControlHelp label="有线中继" text="用两台接入电脑的 USB 接收器协同接收数据。使用时请保持两台都在线。" />
      </span>
      <div className="flex items-center gap-2">
        {reason && <span className="text-zinc-500">{tr(reason)}</span>}
        {!enabled && candidates.length > 1 && <HSelect value={peer?.serial ?? ''}
          onChange={setChoice} options={candidates.map(d => ({ value: d.serial, label: d.serial }))} />}
        <HSwitch ariaLabel="有线中继" checked={enabled} disabled={busy || !!reason} onChange={toggle}/>
      </div>
    </div>
    {enabled && <div className="grid grid-cols-2 gap-2">
      {pair.map((serial, i) => {
        const d = dongles.find(item => item.serial === serial && item.open);
        const slots = d?.slots.filter(s => s.used) ?? [];
        return <div key={serial} className="glass-well min-w-0 rounded-xl px-3 py-2 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-1">
            <b>{tr('接收器')} {tr(i === 0 ? 'A' : 'B')}</b>
            <span>{tr(!d ? '未连接' : !bothOnline ? '等待另一台接收器' : d.wiredPolling ? '轮询中' : '等待驱动调度')}</span>
          </div>
          <div className="break-all font-mono text-[10px] text-zinc-500">{serial}</div>
          <ul className="mt-1 space-y-0.5 border-l border-zinc-400/40 pl-2">
            {slots.map(s => <li key={s.slot}>{s.nickname || s.serial || s.pairId || tr(`槽位 S${s.slot}`)} · {tr(s.active ? '在线' : '离线')}</li>)}
          </ul>
          {d && !slots.length && <span className="text-zinc-500">{tr('暂无配对设备')}</span>}
        </div>;
      })}
    </div>}
  </div>;
}
