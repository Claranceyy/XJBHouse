import { useRef, useState } from 'react';
import { WifiIcon } from '@heroicons/react/20/solid';
import { hardwareJobs, sendTelemetryCmd } from '../backend';
import { tr } from '../i18n';
import { idleStockReceivers } from '../lib/stockPairing';
import type { TelemetryReceiver } from '../types';
import { HBadge, HButton, HSelect } from './ui';

export function StockPairControl({ receivers, ready, online, blocked, toast }: {
  receivers: TelemetryReceiver[];
  ready: boolean;
  online: boolean;
  blocked: boolean;
  toast: (message: string, error?: boolean) => void;
}) {
  const [selected, setSelected] = useState('');
  const [sending, setSending] = useState(false);
  const lock = useRef(false);
  const idle = ready && online ? idleStockReceivers(receivers) : [];
  const receiver = selected ? (idle.includes(selected) ? selected : '') : idle.length === 1 ? idle[0] : '';

  async function start() {
    if (!receiver || blocked || lock.current || hardwareJobs.busy) return;
    lock.current = true;
    setSending(true);
    try {
      await sendTelemetryCmd({ cmd: 'pair', receiver, seconds: 30 }, true);
      toast(tr('接收器已开始配对（30 秒）'));
    } catch (e) {
      toast(String(e), true);
    } finally {
      lock.current = false;
      setSending(false);
    }
  }

  return (
    <div className="flex items-center gap-2">
      {idle.length === 1 && receiver ? <HBadge tone="zinc" className="font-mono">{receiver}</HBadge>
        : idle.length > 0 && (
          <HSelect className="w-44" value={receiver} onChange={setSelected} disabled={sending || blocked}
            options={[{ value: '', label: tr('选择接收器') }, ...idle.map(value => ({ value, label: value }))]} />
        )}
      <HButton variant="primary" size="sm" disabled={!receiver || blocked || sending}
        title={tr(!ready ? '正在等待读取接收器列表' : !online
          ? '请接入 Doorman 接收器，或在 SteamVR 中启动 XJB 定位驱动后再配对' : undefined)}
        onClick={() => void start()}>
        <WifiIcon className="size-3.5" />
        {online && ready && !idle.length ? tr('没有空闲接收器') : tr('开始配对（30 秒）')}
      </HButton>
    </div>
  );
}
