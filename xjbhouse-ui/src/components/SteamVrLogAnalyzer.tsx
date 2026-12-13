import { joinNames, msg, tr } from '../i18n';
import { ControlHelp } from './ControlHelp';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Dialog, DialogBackdrop, DialogPanel, DialogTitle } from '@headlessui/react';
import {
  ArrowDownTrayIcon, ArrowLeftIcon, ArrowPathIcon, ChartBarIcon, FolderOpenIcon,
  DocumentTextIcon, XMarkIcon,
} from '@heroicons/react/20/solid';
import { invoke } from '@tauri-apps/api/core';
import { hasTauri } from '../runtime';
import { formatBridgeError } from '../backend';
import { HBadge, HButton } from './ui';
import {
  deviceLabel, eventEvidence, eventNames, eventRecoveryLabel, exportSteamReport, formatLogTime,
  formatWall, num, wallNumber, type EventKind, type SelectedSteamLog,
  type SteamLogListing, type SteamSession, type LogOrigin,
} from '../lib/steamvrLog';
import { SteamLogClient } from '../lib/steamvrLogClient';
import type { DisplayDevice as DeviceSummary, DisplayReport as SteamReport } from '../lib/steamvrLogSession';

import { exportGeneralReport, logKind, logKindNames, reprojection, type GeneralReport, type LogKind } from '../lib/steamvrGeneralLog';
type Selected = { session: SteamSession; file: string; path: string | null; kind: LogKind; imported: boolean; origin: LogOrigin | null };
type Tab = 'overview' | 'optical' | 'wireless' | 'bases' | 'events';
const tabs: { id: Tab; title: string }[] = [
  { id: 'overview', title: '诊断总览' }, { id: 'optical', title: '光学与 IMU' },
  { id: 'wireless', title: '无线 / 接收器' }, { id: 'bases', title: '基站与解算' },
  { id: 'events', title: '异常时间线' },
];
const classInput = 'rounded-lg border border-zinc-900/10 bg-white/70 px-2.5 py-1.5 text-xs text-zinc-800 placeholder:text-zinc-600 dark:border-white/10 dark:bg-zinc-800 dark:text-zinc-100 dark:placeholder:text-zinc-400';
const muted = 'text-zinc-500 dark:text-zinc-400';
const column = 'whitespace-nowrap px-3 py-2.5 text-left align-top';
const heading = 'border-b border-zinc-900/10 bg-zinc-900/[0.035] text-[11px] font-semibold text-zinc-600 dark:border-white/10 dark:bg-white/[0.035] dark:text-zinc-300';
const rowClass = 'border-b border-zinc-900/[0.06] last:border-0 dark:border-white/[0.06]';
const box = 'rounded-xl border border-zinc-900/10 bg-white/35 p-3 dark:border-white/10 dark:bg-white/[0.035]';
const eventColor: Record<EventKind, string> = {
  optical: '#3b82f6', position: '#a855f7', imu: '#eab308', tracking: '#71717a',
  disconnect: '#f97316', signal: '#e11d48', coast: '#14b8a6', base: '#8b5cf6',
};
const duration = (s: SteamSession) => {
  const seconds = Math.max(0, (wallNumber(s.end) - wallNumber(s.start)) / 1000);
  if (seconds < 60) return seconds.toFixed(1) + tr(' 秒');
  const minutes = Math.round(seconds / 60);
  return minutes < 60 ? minutes + tr(' 分钟') : Math.floor(minutes / 60) + tr(' 小时 ') + (minutes % 60) + tr(' 分钟');
};
function DeviceName({ d }: { d: DeviceSummary }) {
  return <div className="max-w-[255px]">
    <div className="font-semibold text-zinc-800 dark:text-white">{tr(deviceLabel(d))}</div>
    <div className={'break-all font-mono text-[10px] ' + muted}>{d.serial}</div>
  </div>;
}
function Empty({ children }: { children: React.ReactNode }) {
  return <div className={'rounded-xl border border-dashed border-zinc-900/15 p-8 text-center text-xs dark:border-white/15 ' + muted}>{tr(children)}</div>;
}
function Stat({ label, value, detail, tone }: { label: string; value: string | number; detail: string; tone?: string }) {
  return <div className={box}>
    <div className={'text-xs font-semibold ' + muted}>{tr(label)}</div>
    <div className={'mt-1 text-2xl font-bold tabular-nums ' + (tone ?? 'text-zinc-900 dark:text-white')}>{tr(value)}</div>
    <div className={'mt-1 text-[10.5px] ' + muted}>{tr(detail)}</div>
  </div>;
}
function Spark({ values: sampled, max, color }: { values: number[]; max: number; color: string }) {
  if (!sampled.length) return <span className={muted}>—</span>;
  const points = sampled.map((v, i) => (2 + 116 * i / Math.max(1, sampled.length - 1)) + ',' + (26 - 23 * Math.max(0, Math.min(1, v / max)))).join(' ');
  return <svg className="h-7 w-[120px]" viewBox="0 0 120 28" role="img" aria-label={tr('按时间顺序的采样趋势')}>
    <title>{tr('周期采样趋势（分桶峰值，非瞬时读数）')}</title>
    <line x1="2" y1="26" x2="118" y2="26" stroke="currentColor" opacity=".15" />
    {sampled.length === 1 ? <circle cx="60" cy={26 - 23 * Math.max(0, Math.min(1, sampled[0] / max))} r="2.5" fill={color} /> : <polyline points={points} fill="none" stroke={color} strokeWidth="1.5" strokeLinejoin="round" />}
  </svg>;
}
function Table({ headers, children }: { headers: string[]; children: React.ReactNode }) {
  return <div className="overflow-x-auto rounded-xl border border-zinc-900/10 dark:border-white/10">
    <table className="w-full text-xs tabular-nums">
      <thead className={heading}><tr>{headers.map(h => <th key={h} className={column}>{tr(h)}</th>)}</tr></thead>
      <tbody>{tr(children)}</tbody>
    </table>
  </div>;
}
function Overview({ report }: { report: SteamReport }) {
  const physical = report.devices.filter(d => d.serial.startsWith('LHR-'));
  return <div className="space-y-4">
    <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
      <Stat label="光学样本缺失" value={report.counts.optical} detail="明确记录的光学重置" tone="text-blue-600 dark:text-blue-400" />
      <Stat label="通信异常" value={report.counts.disconnect + report.counts.signal} detail={'断开 ' + report.counts.disconnect + ' · 数据中断 ' + report.counts.signal} tone="text-orange-600 dark:text-orange-400" />
      <Stat label="其他追踪异常" value={report.counts.position + report.counts.imu + report.counts.tracking} detail="越界 / IMU / 其他" tone="text-violet-600 dark:text-violet-400" />
      <Stat label="多设备集中异常" value={report.clusters.length} detail="至少 3 台设备 / 3 秒内报告" />
    </div>
    <div className={box}>
      <h3 className="mb-2 text-sm font-bold text-zinc-900 dark:text-white">{tr('排查建议')}</h3>
      <ul className="space-y-2 text-xs leading-relaxed text-zinc-700 dark:text-zinc-200">
        {report.suggestions.map((s, i) => <li key={i} className="flex gap-2"><span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-current opacity-55" />{tr(s)}</li>)}
      </ul>
      <div className={'mt-3 text-[11px] ' + muted}>{tr('自动规则分析 · 现象与原因分开呈现；需用户结合实际操作场景验证。')}</div>
    </div>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="text-sm font-bold text-zinc-900 dark:text-white">{tr('设备概况')} <span className={'ml-1 font-normal ' + muted}>{physical.length} {tr('台 Lighthouse 设备')}</span></h3>
      <div className="flex flex-wrap gap-1.5">
        <HBadge>{tr('重置')} {report.resets}</HBadge><HBadge>Lost {report.lost}</HBadge><HBadge>{tr('记录的续追')} {report.counts.coast}</HBadge><HBadge>{tr('光学窗口')} {report.lightWindows}</HBadge><HBadge>{tr('无线窗口')} {report.linkWindows}</HBadge>
      </div>
    </div>
    {!physical.length ? <Empty>{tr('没有可识别的设备诊断记录')}</Empty> : <Table headers={['设备', '光学重置', '通信断开', '已连接断流', '记录的续追', '越界', 'IMU / 其他', 'Lost 恢复 / 未观测', '无线轮询丢包均值']}>
      {physical.map(d => <tr key={d.serial} className={rowClass}>
        <td className={column}><DeviceName d={d} /></td><td className={column}>{d.counts.optical}</td>
        <td className={column}>{d.counts.disconnect}</td><td className={column}>{d.counts.signal}</td><td className={column}>{d.counts.coast}</td><td className={column}>{d.counts.position}</td>
        <td className={column}>{d.counts.imu} / {d.counts.tracking}</td>
        <td className={column}>{d.recoveries} / {d.unresolved}</td><td className={column}>{num(d.meanLoss, 1, '%')}</td>
      </tr>)}
    </Table>}
    <div className={'text-[11px] leading-relaxed ' + muted}>
      {tr('已过滤待机 / 退出阶段的断开')} {report.shutdownDisconnects} {tr('条。角色（若有）来自当前 SteamVR 配置，不代表历史角色。 同一追踪重置及 Lost 状态只计为一次事件；周期窗口中的重置次数不再累加。续追次数只统计驱动明确记录的区间，旧驱动缺少此字段时不能推断为无续追。 对于日志开始前已连接的设备，可能出现无法可靠映射到序列号的 Slot 统计。')}
    </div>
  </div>;
}
function Optical({ report }: { report: SteamReport }) {
  const devices = report.devices.filter(d => d.serial.startsWith('LHR-'));
  return <div className="space-y-3">
    <p className={'text-xs leading-relaxed ' + muted}>{tr('光学帧利用率 = 有效帧 / 已记录光学帧；不是空间覆盖率。光学相对 IMU 的 p95 是内部同步数据，不代表端到端追踪延迟。缺失数据用 — 表示。')}</p>
    {!devices.length ? <Empty>{tr('没有光学诊断数据')}</Empty> : <Table headers={['设备', '光学帧 / 有效帧', '利用率', '过晚 / 其他拒绝', 'IMU 平均采样率', '窗口 p95 最大值', '最长 Lost 恢复', '利用率趋势']}>
      {devices.map(d => <tr key={d.serial} className={rowClass}>
        <td className={column}><DeviceName d={d} /><div className={'mt-1 text-[10px] ' + muted}>{d.lightCount} {tr('个完整窗口')}</div></td>
        <td className={column}>{d.lightCount ? d.lightFrames.toLocaleString() + ' / ' + d.lightUsed.toLocaleString() : '—'}</td>
        <td className={column}>{num(d.utilization, 1, '%')}</td>
        <td className={column}>{d.lightCount ? d.lightLate.toLocaleString() + ' / ' + d.lightOther.toLocaleString() : '—'}</td>
        <td className={column}>{num(d.imuHz, 1, ' Hz')}</td><td className={column}>{num(d.lightP95Max, 0, ' ms')}</td>
        <td className={column}>{num(d.longestRecovery, 3, ' s')}<div className={'text-[10px] ' + muted}>{tr('未观测')} {d.unresolved}</div></td>
        <td className={column}><Spark values={d.utilizationTrend} max={100} color="#3b82f6" /></td>
      </tr>)}
    </Table>}
    <div className={box}>
      <h3 className="mb-2 text-xs font-bold">{tr('光学缺失事件')}</h3>
      {report.events.filter(e => e.kind === 'optical').length === 0 ? <p className={'text-xs ' + muted}>{tr('所选范围内没有明确记录的无光学样本事件。')}</p> :
        report.events.filter(e => e.kind === 'optical').slice(0, 12).map((e, i) =>
          <div key={i} className="border-b border-zinc-900/[0.06] py-2 text-xs last:border-0 dark:border-white/[0.06]">
            <b>{formatLogTime(e.time)} · {e.serial}</b><span className={'ml-2 ' + muted}>{num(e.recovery, 3, ' s')} {tr('恢复')}</span>
            <p className={'mt-1 ' + muted}>{tr(eventEvidence(e))}</p>
          </div>)}
      {report.counts.optical > 12 && <p className={'mt-2 text-[11px] ' + muted}>{tr('其余记录可在异常时间线中查看。')}</p>}
    </div>
  </div>;
}
function Wireless({ report }: { report: SteamReport }) {
  const devices = report.devices.filter(d => d.linkCount || d.counts.disconnect || d.counts.signal);
  const range = (a: [number, number] | null) => a ? a.join(' ~ ') : '—';
  return <div className="space-y-3">
    <p className={'text-xs leading-relaxed ' + muted}>{tr('Doorman 轮询应答丢包率按日志窗口加权统计；RSSI 分别为接收器端 / 设备端的报告值。丢包率、Drops/s 与追踪丢失不是同一指标。已连接断流是驱动报告的数据中断，不直接判定 RF 干扰。无法证明整个窗口内 Slot 与设备对应关系时，保留 Slot 独立统计。')}</p>
    {!devices.length ? <Empty>{tr('此驱动或时间范围没有无线链路统计，不能据此判断无线正常。')}</Empty> : <Table headers={['设备 / Slot', '接收器与 Slot', '丢包率均值 / 峰值', '≥10% 窗口', '接收器 RSSI (dBm)', '设备 RSSI (dBm)', '平均 kB/s', '峰值 Drops/s', '断开', '数据中断', '丢包趋势']}>
      {devices.map(d => <tr key={d.serial} className={rowClass}>
        <td className={column}><DeviceName d={d} /><span className={'text-[10px] ' + muted}>{d.linkCount} {tr('个窗口')}</span></td>
        <td className={column}>{d.slots.length ? d.slots.map(slot => <div key={slot} className="max-w-[180px] whitespace-normal break-all font-mono text-[10px]">{slot}</div>) : '—'}</td>
        <td className={column}>{num(d.meanLoss, 1, '%')} / {num(d.peakLoss, 1, '%')}</td>
        <td className={column}>{tr(d.linkCount ? d.highLossWindows : '—')}</td>
        <td className={column}>{range(d.rssiDongle)}</td><td className={column}>{range(d.rssiDevice)}</td>
        <td className={column}>{num(d.meanKbps, 1)}</td><td className={column}>{num(d.peakDrops, 1)}</td>
        <td className={column}>{d.counts.disconnect}</td><td className={column}>{d.counts.signal}</td>
        <td className={column}><Spark values={d.lossTrend} max={100} color="#f97316" /></td>
      </tr>)}
    </Table>}
    <h3 className="text-sm font-bold">{tr('Doorman 无线频道')}</h3>
    {!report.channels.length ? <Empty>{tr('未提供频道质量数据')}</Empty> : <Table headers={['接收器', '频率', '已报告均值', '峰值', '停用 / 报告窗口']}>
      {report.channels.map(c => <tr key={c.dongle + c.frequency} className={rowClass}>
        <td className={column}><span className="font-mono text-[10px]">{c.dongle}</span></td>
        <td className={column}>{c.frequency} MHz</td><td className={column}>{num(c.meanLoss, 1, '%')}</td>
        <td className={column}>{num(c.worstLoss, 1, '%')}</td><td className={column}>{c.off} / {c.windows}</td>
      </tr>)}
    </Table>}
    <p className={'text-[11px] ' + muted}>{tr('未可靠关联序列号的 Slot 窗口：')}{report.unassignedLinkWindows}{tr('。≥10% 是用于排查的关注阈值，不是官方故障判据；频道停用不等于无线故障。')}</p>
  </div>;
}
function Bases({ report }: { report: SteamReport }) {
  return <div className="space-y-3">
    <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
      <Stat label="基站相关警告" value={report.counts.base} detail="警告行数，不是丢失帧数" />
      <Stat label="定位越界" value={report.counts.position} detail="明确记录的追踪重置" />
      <Stat label="IMU 异常" value={report.counts.imu} detail="明确记录的 IMU 重置" />
      <Stat label="空间解算不稳定记录" value={report.roomUnsettled} detail={'已稳定记录 ' + report.roomSettled + ' 条（含启动）'} />
    </div>
    {!report.bases.length ? <Empty>{tr('没有基站诊断记录')}</Empty> : <Table headers={['基站', '发现该基站的设备（日志记录）', '出现解算警告的设备', '警告条数']}>
      {report.bases.map(b => <tr key={b.id} className={rowClass}>
        <td className={column}><b className="font-mono">{b.id}</b></td>
        <td className={column}><div className="max-w-[350px] whitespace-normal break-words">{joinNames(b.seenBy) || '—'}</div></td>
        <td className={column}><div className="max-w-[350px] whitespace-normal break-words">{joinNames(b.warnedDevices) || '—'}</div></td>
        <td className={column}>{b.warnings}</td>
      </tr>)}
    </Table>}
    <p className={'text-xs leading-relaxed ' + muted}>{tr('连续光学帧被拒绝的警告与基站 ID 关联，但不证明基站本体故障。请结合设备位置、遮挡和反射环境检查；基站被发现的记录不代表持续可见率。')}</p>
  </div>;
}
function Events({ report }: { report: SteamReport }) {
  const [kind, setKind] = useState<EventKind | 'all'>('all');
  const [serial, setSerial] = useState('all');
  const [page, setPage] = useState(0);
  const filtered = report.events.filter(e => (kind === 'all' || kind === e.kind) && (serial === 'all' || serial === e.serial));
  const pages = Math.max(1, Math.ceil(filtered.length / 80)), currentPage = Math.min(page, pages - 1);
  const devices = report.devices.filter(d => report.events.some(e => e.serial === d.serial && e.kind !== 'base'));
  const span = Math.max(1, report.end - report.start);
  return <div className="space-y-3">
    {devices.length > 0 && <div className={box}>
      <div className="mb-2 flex flex-wrap gap-3 text-[10px]">{Object.entries(eventNames).filter(([k]) => k !== 'base').map(([k, title]) => <span key={k}><span className="mr-1 inline-block size-2 rounded-full" style={{ background: eventColor[k as EventKind] }} />{tr(title)}</span>)}</div>
      <div className="space-y-1.5">
        {devices.map(d => <div key={d.serial} className="grid grid-cols-[118px_1fr] items-center gap-2">
          <span className="truncate text-[10px]" title={d.serial}>{tr(deviceLabel(d))}</span>
          <div className="relative h-4 rounded-md bg-zinc-900/[0.05] dark:bg-white/[0.05]">
            {report.events.filter(e => e.serial === d.serial && e.kind !== 'base').map((e,i) => <span key={i} title={formatLogTime(e.time) + ' ' + tr(eventNames[e.kind])} className="absolute top-0.5 h-3 min-w-[3px] rounded-sm" style={{ left: Math.min(99.5, (e.time - report.start) / span * 100) + '%', width: Math.min(100 - (e.time - report.start)/span*100, (e.recovery ?? 0) * 1000 / span * 100) + '%', background: eventColor[e.kind] }} />)}
          </div>
        </div>)}
        <div className={'flex justify-between pl-[126px] text-[10px] ' + muted}><span>{formatLogTime(report.start)}</span><span>{formatLogTime(report.end)}</span></div>
      </div>
    </div>}
    {report.clusters.length > 0 && <div className={box}>
      <h3 className="mb-2 text-xs font-bold">{tr('集中异常（可能存在共同影响）')}</h3>
      {report.clusters.map((g,i) => <p key={i} className={'py-1 text-xs ' + muted}>{formatLogTime(g.start)} — {formatLogTime(g.end)} · {g.serials.length} {tr('台 ·')} {joinNames(g.serials)}</p>)}
    </div>}
    <div className="flex flex-wrap items-center gap-2">
      <select className={classInput} aria-label={tr('事件类型')} value={kind} onChange={e => {setKind(e.target.value as EventKind | 'all');setPage(0);}}>
        <option value="all">{tr('全部类型')}</option>{Object.entries(eventNames).map(([k,v]) => <option key={k} value={k}>{tr(v)}</option>)}
      </select>
      <select className={classInput} aria-label={tr('事件设备')} value={serial} onChange={e => {setSerial(e.target.value);setPage(0);}}>
        <option value="all">{tr('全部设备')}</option>{report.devices.filter(d => report.events.some(e => e.serial === d.serial)).map(d => <option key={d.serial} value={d.serial}>{tr(deviceLabel(d))} · {d.serial}</option>)}
      </select>
      <span className={'text-xs ' + muted}>{filtered.length} {tr('条')}</span>
      <div className="ml-auto flex items-center gap-1.5"><HButton size="xs" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>{tr('上一页')}</HButton><span className="text-xs">{currentPage + 1}/{pages}</span><HButton size="xs" disabled={currentPage + 1 >= pages} onClick={() => setPage(currentPage + 1)}>{tr('下一页')}</HButton></div>
    </div>
    {!filtered.length ? <Empty>{tr('所选类型及设备无事件记录')}</Empty> : <Table headers={['发生时间（日志时钟）', '设备 / 类型', '恢复时间', '相关窗口与日志证据']}>
      {filtered.slice(currentPage * 80, currentPage * 80 + 80).map((e,i) => <tr key={e.time + ':' + i} className={rowClass}>
        <td className={column}>{formatLogTime(e.time)}<div className={'font-mono text-[10px] ' + muted}>{formatWall(e.time).slice(20)} ms</div></td>
        <td className={column}><span className="inline-block size-2 rounded-full" style={{ background: eventColor[e.kind] }} /> <b>{tr(eventNames[e.kind])}</b><div className={'font-mono text-[10px] ' + muted}>{e.serial}</div></td>
        <td className={column}>{tr(eventRecoveryLabel(e))}</td>
        <td className={column}><div className="min-w-[200px] max-w-[650px] whitespace-normal break-words">{tr(eventEvidence(e))}</div>
          <details className={'mt-1 max-w-[650px] whitespace-normal break-all text-[10px] ' + muted}><summary className="cursor-pointer hover:underline">{tr('原始日志证据')}</summary><code>{e.raw}</code></details>
        </td>
      </tr>)}
    </Table>}
    <div className={'text-[11px] ' + muted}>{tr('彩条表示可观测的 Lost / 通信断开时长；数据中断标记为驱动报告发生点，报告断流时长不等同于警告到恢复的时间。相关 10–60 秒周期窗口仅提供旁证，不代表该瞬间的测量。')}</div>
  </div>;
}

function GeneralViewer({ report, kind, tab }: { report: GeneralReport; kind: LogKind; tab: Tab }) {
  const [level, setLevel] = useState('all');
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(0);
  const filtered = useMemo(() => report.events.filter(e => (level === 'all' || e.level === level) &&
    (e.category + ' ' + e.message).toLowerCase().includes(query.toLowerCase())), [report, level, query]);
  const pages = Math.max(1, Math.ceil(filtered.length / 80)), currentPage = Math.min(page, pages - 1);
  if (tab === 'events') return <div className="space-y-3">
    <div className="flex flex-wrap items-center gap-2">
      <select className={classInput} aria-label={tr('日志级别')} value={level} onChange={e => {setLevel(e.target.value);setPage(0);}}>
        <option value="all">{tr('全部关键记录')}</option><option value="warning">WARN</option><option value="error">ERROR</option><option value="diagnostic">{tr('其他诊断')}</option>
      </select>
      <input className={classInput + ' min-w-[200px]'} aria-label={tr('搜索日志记录')} placeholder={tr('搜索记录内容 / 分类')} value={query} onChange={e => {setQuery(e.target.value);setPage(0);}} />
      <span className={'text-xs ' + muted}>{filtered.length} {tr('条')}</span>
      <div className="ml-auto flex items-center gap-1"><HButton size="xs" disabled={currentPage === 0} onClick={() => setPage(currentPage-1)}>{tr('上一页')}</HButton><span className="text-xs">{currentPage+1}/{pages}</span><HButton size="xs" disabled={currentPage+1 >= pages} onClick={() => setPage(currentPage+1)}>{tr('下一页')}</HButton></div>
    </div>
    {filtered.length ? <Table headers={['时间', '日志级别 / 分类', '原始关键记录']}>
      {filtered.slice(currentPage*80, currentPage*80+80).map((e,i) => <tr key={e.time + ':' + i} className={rowClass}>
        <td className={column}>{formatLogTime(e.time)}</td>
        <td className={column}><HBadge tone={e.level === 'error' ? 'rose' : e.level === 'warning' ? 'amber' : 'zinc'}>{tr(e.level === 'error' ? 'ERROR' : e.level === 'warning' ? 'WARN' : '诊断')}</HBadge><p className={'mt-1 ' + muted}>{tr(e.category)}</p></td>
        <td className={column}><div className="max-w-[820px] whitespace-pre-wrap break-all font-mono text-[11px]">{e.message}</div></td>
      </tr>)}
    </Table> : <Empty>{tr('没有匹配的关键记录。')}</Empty>}
  </div>;
  return <div className="space-y-4">
    <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
      <Stat label="时间戳记录" value={report.entries.toLocaleString()} detail="所选范围内的日志行" />
      <Stat label="WARN 警告" value={report.warnings} detail="日志记录，不等于故障次数" tone="text-amber-600 dark:text-amber-400" />
      <Stat label="ERROR 错误" value={report.errors} detail="日志记录，不等于故障次数" tone="text-rose-600 dark:text-rose-400" />
      <Stat label={kind === 'compositor' ? '帧同步超时' : '其他诊断'} value={kind === 'compositor' ? report.acquireTimeouts : report.diagnostics} detail={kind === 'compositor' ? 'WaitForAcquire 超时记录' : '明确记录的异常信息'} />
    </div>
    <div className={box + ' text-xs leading-relaxed'}>
      {tr(kind === 'compositor' ? '这是 SteamVR 合成器性能日志。下方数据为日志中实际写出的应用累计快照，相同 PID 多次统计不相加；日期筛选不会把累计数据换算成该时段的真实帧数。零 dropped 不等于没有卡顿，请同时查看重投影和帧时。' :
        '这是 SteamVR 应用或组件日志，适合查看连接、启动、输入、驱动及其他警告。光学和 Doorman 无线诊断请选择 vrserver 追踪主日志；此类文件未出现追踪字段并不代表没有丢追。')}
    </div>
    {(kind === 'compositor' || report.snapshots.length > 0) && <>
      <h3 className="text-sm font-bold text-zinc-900 dark:text-white">{tr('应用帧表现 · 累计快照')}</h3>
      {report.snapshots.length ? <Table headers={['统计时间', '应用 / PID', '目标 FPS', 'presents', 'dropped', '重投影', '应用 CPU / GPU', '合成器 CPU / GPU', '帧超时计数']}>
        {[...report.snapshots].reverse().map((s,i) => <tr key={s.time+':'+s.pid+':'+i} className={rowClass}>
          <td className={column}>{formatLogTime(s.time)}</td>
          <td className={column}><b>{tr(s.application ?? '未知应用')}</b><div className={muted}>PID {s.pid}</div></td>
          <td className={column}>{num(s.targetFps,0)}</td><td className={column}>{s.presents?.toLocaleString() ?? '—'}</td>
          <td className={column}>{s.dropped?.toLocaleString() ?? '—'}</td><td className={column}>{num(reprojection(s),2,'%')}<div className={muted}>{s.reprojected?.toLocaleString() ?? '—'} {tr('次')}</div></td>
          <td className={column}>{num(s.appCpuMs,3,' ms')} / {num(s.appGpuMs,3,' ms')}<div className={muted}>{tr('预算')} {s.targetFps ? num(1000/s.targetFps,2,' ms') : '—'}</div></td>
          <td className={column}>{num(s.compositorCpuMs,3,' ms')} / {num(s.compositorGpuMs,3,' ms')}</td>
          <td className={column}>{s.timeoutCount?.toLocaleString() ?? '—'}</td>
        </tr>)}
      </Table> : <Empty>{tr('此时间段没有合成器累计帧统计；可尝试完整会话。')}</Empty>}
    </>}
    <h3 className="text-sm font-bold text-zinc-900 dark:text-white">{tr('关键日志分类')}</h3>
    {!report.categories.length ? <Empty>{tr('所选范围内没有识别到明确的 WARN / ERROR / 诊断记录。')}</Empty> : <Table headers={['分类', '记录条数']}>
      {report.categories.map(c => <tr key={c.category} className={rowClass}><td className={column}>{tr(c.category)}</td><td className={column}>{c.count.toLocaleString()}</td></tr>)}
    </Table>}
    <p className={'text-[11px] ' + muted}>{tr('细节可在「关键日志」标签中查询原文。请区分用户主动退出、应用正常重启和真正运行故障。')}</p>
  </div>;
}

type FileChoice = {
  key: string; file: string; path: string | null; bytes: number; sessions: SteamSession[]; origin: LogOrigin | null;
  filtered: SteamSession[]; kind: LogKind; imported: boolean; error: string | null;
};
const bytesText = (bytes: number) => bytes < 1024 ? bytes + ' B' : bytes < 1024*1024 ? (bytes/1024).toFixed(1) + ' KB' : (bytes/1024/1024).toFixed(2) + ' MB';
function sessionTitle(s: SteamSession, kind: LogKind) {
  if (s.driver) return s.partial ? '轮转片段 / 起点未知' : s.shutdown ? '记录待机 / 结束' : '驱动会话';
  return s.partial ? '日志片段' : kind === 'tracking' ? s.shutdown ? '已记录退出' : '未记录退出' : '进程会话';
}
const originNames: Record<LogOrigin, string> = {
  xjbhouse: 'XJBHouse 驱动日志', steamvr: 'SteamVR 日志', legacy: '旧版 OpenHouse 日志',
};
const sourceOrder: LogOrigin[] = ['xjbhouse', 'steamvr', 'legacy'];
function fullStart(ss: SteamSession[]) { return ss.reduce((a,s) => !a || s.start < a ? s.start : a, ''); }
function fullEnd(ss: SteamSession[]) { return ss.reduce((a,s) => !a || s.end > a ? s.end : a, ''); }

export function SteamVrLogAnalyzer({ open, onClose, toast }: { open: boolean; onClose: () => void; toast: (msg: string, err?: boolean) => void }) {
  const [origin, setOrigin] = useState<LogOrigin>('xjbhouse');
  const [listing, setListing] = useState<SteamLogListing | null>(null);
  const [selected, setSelected] = useState<Selected | null>(null);
  const [report, setReport] = useState<SteamReport | null>(null);
  const [general, setGeneral] = useState<GeneralReport | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [date, setDate] = useState('');
  const [category, setCategory] = useState<LogKind | 'all'>('all');
  const [search, setSearch] = useState('');
  const [expanded, setExpanded] = useState<string | null>(null);
  const [imported, setImported] = useState<{ file: File; kind: LogKind; sessions: SteamSession[] } | null>(null);
  const [tab, setTab] = useState<Tab>('overview');
  const [rangeStart, setRangeStart] = useState(''), [rangeEnd, setRangeEnd] = useState('');
  const [anonymous, setAnonymous] = useState(true);
  const token = useRef(0);
  const analyzer = useRef<SteamLogClient | null>(null);
  function client() { return analyzer.current ??= new SteamLogClient(); }
  function cancelAnalysis() {
    token.current++;
    analyzer.current?.dispose();
    analyzer.current = null;
  }
  const fileInput = useRef<HTMLInputElement>(null);
  const native = hasTauri();

  async function refresh(source: LogOrigin = origin) {
    const request = ++token.current;
    setBusy(true); setError(''); setExpanded(null);
    try {
      const data = native ? await invoke<SteamLogListing>('xjb_steamvr_log_list', { origin: source }) : {origin: source, directory: null, files: [], roles: {}};
      if (token.current === request) setListing(data);
    } catch (e) { if (token.current === request) setError(formatBridgeError(e)); }
    finally { if (token.current === request) setBusy(false); }
  }
  useEffect(() => {
    if (open) { setSelected(null); setReport(null); setGeneral(null); setDate(''); setCategory('all'); setSearch(''); setImported(null); setListing(null); setOrigin('xjbhouse'); void refresh('xjbhouse'); }
    return cancelAnalysis;
  }, [open]);

  function switchOrigin(source: LogOrigin) {
    if (source === origin) return;
    cancelAnalysis();
    setOrigin(source); setListing(null); setCategory('all'); setSearch(''); setDate(''); setImported(null);
    setExpanded(null); setSelected(null); setReport(null); setGeneral(null);
    void refresh(source);
  }
  const allFiles = useMemo<FileChoice[]>(() => {
    const rs: FileChoice[] = (listing?.files ?? []).map(f => ({
      key: 'local:' + f.path, origin: listing!.origin, file: f.name, path: f.path, bytes: f.bytes, sessions: f.sessions, filtered: f.sessions,
      kind: logKind(f.name), imported: false, error: f.error,
    }));
    if (imported) rs.push({key:'import:' + imported.file.name, origin:null, file:imported.file.name, path:null, bytes:imported.file.size, sessions:imported.sessions, filtered:imported.sessions,
      kind:imported.kind, imported:true, error:null});
    return rs;
  }, [listing, imported]);
  const rows = useMemo<FileChoice[]>(() => allFiles
    .filter(f => (category === 'all' || f.kind === category) && (f.file.toLowerCase().includes(search.trim().toLowerCase())))
    .map(f => ({...f, filtered:f.sessions.filter(s => !date || s.start.slice(0,10) <= date && s.end.slice(0,10) >= date).sort((a,b) => b.start.localeCompare(a.start))}))
    .filter(f => !date || f.filtered.length > 0)
    .sort((a,b) => fullEnd(b.filtered).localeCompare(fullEnd(a.filtered)) || a.file.localeCompare(b.file)), [allFiles, category, search, date]);
  const totalSessions = allFiles.reduce((sum,f) => sum + f.sessions.length,0);
  const trackingSessions = allFiles.filter(f => f.kind === 'tracking').reduce((sum,f) => sum + f.sessions.length,0);

  async function openLog(file: FileChoice, session: SteamSession) {
    const request = ++token.current;
    setBusy(true); setError('');
    try {
      if (file.imported && !imported) throw new Error('请重新导入日志');
      const source = file.imported ? { file: imported!.file, index: file.sessions.indexOf(session) } : {
        name: file.file, data: await invoke<SelectedSteamLog>('xjb_steamvr_log_read', { origin: file.origin, file: file.file, start: session.start, pid: session.pid }),
      };
      if (request !== token.current) return;
      const data = await client().run({ type: 'open', source, date });
      if (request !== token.current || data.type !== 'analysis') return;
      setReport(data.report); setGeneral(data.general);
      setRangeStart(date ? date + 'T00:00' : ''); setRangeEnd(date ? date + 'T23:59' : ''); setTab('overview');
      setSelected({ session: data.session, file: file.file, path: file.path, kind: data.kind, imported: file.imported, origin: file.origin });
    } catch (e) { if (request === token.current) setError(formatBridgeError(e)); }
    finally { if (request === token.current) setBusy(false); }
  }
  async function locate(file?: string, source: LogOrigin = origin) {
    try { await invoke('xjb_steamvr_log_open', { origin: source, file: file ?? null }); }
    catch (e) { toast(formatBridgeError(e), true); }
  }
  async function copyPath(path: string) {
    try { await navigator.clipboard.writeText(path); toast('已复制原始日志路径'); }
    catch (e) { setError('无法复制路径，请手动选择路径：' + path); }
  }
  async function importFile(file: File) {
    cancelAnalysis();
    const request = ++token.current;
    setBusy(true); setError('');
    try {
      const data = await client().run({ type: 'import', file });
      if (request === token.current && data.type === 'import') {
        setImported({ file, kind: data.kind, sessions: data.sessions });
        setDate(''); setSearch(''); setCategory('all'); setExpanded('import:' + file.name);
      }
    } catch (e) { if (request === token.current) setError(formatBridgeError(e)); }
    finally { if (request === token.current) setBusy(false); }
  }
  async function applyRange(reset = false) {
    if (!selected || busy) return;
    const request = ++token.current;
    setBusy(true); setError('');
    try {
      const start = reset ? selected.session.start : rangeStart || selected.session.start;
      const end = reset ? selected.session.end : rangeEnd ? (rangeEnd.length === 16 ? rangeEnd + ':59.999' : rangeEnd.length === 19 ? rangeEnd + '.999' : rangeEnd) : selected.session.end;
      const data = await client().run({ type: 'range', start, end });
      if (request !== token.current || data.type !== 'analysis') return;
      setReport(data.report); setGeneral(data.general);
      if (reset) {setRangeStart('');setRangeEnd('');}
    } catch (e) { if (request === token.current) setError(formatBridgeError(e)); }
    finally { if (request === token.current) setBusy(false); }
  }
  async function doExport(copy: boolean) {
    if (!selected || (!report && !general)) return;
    const text = report ? exportSteamReport(report, selected.session, anonymous, tr) : exportGeneralReport(general!, selected.session, selected.kind, anonymous, tr);
    try {
      if (copy) { await navigator.clipboard.writeText(text); toast('已复制诊断报告'); }
      else if (native) {
        const path = await invoke<string>('xjb_steamvr_log_export', { report: text });
        toast('报告已保存：' + path);
      } else {
        const url = URL.createObjectURL(new Blob([text], {type:'text/plain;charset=utf-8'}));
        const link = document.createElement('a'); link.href = url; link.download = 'XJBHouse-SteamVR-report.txt'; link.click(); setTimeout(() => URL.revokeObjectURL(url), 5000);
      }
    } catch (e) { toast(formatBridgeError(e), true); }
  }
  function goBack() { cancelAnalysis(); setBusy(false); setSelected(null); setReport(null); setGeneral(null); setError(''); }
  const active = report ?? general;
  const activeTabs = report ? tabs : [{id:'overview' as Tab,title:'日志概览'},{id:'events' as Tab,title:'关键日志'}];
  return <Dialog open={open} onClose={onClose} className="fixed inset-0 z-50">
    <DialogBackdrop className="fixed inset-0 bg-zinc-950/50 backdrop-blur-sm dark:bg-black/70" />
    <div className="fixed inset-0 flex items-center justify-center p-4 sm:p-6">
      <DialogPanel className="diagnostic-log glass-modal flex h-[min(790px,92vh)] w-full max-w-[1240px] flex-col overflow-hidden rounded-2xl text-zinc-900 shadow-2xl scheme-light dark:text-zinc-100 dark:shadow-black/80 dark:scheme-dark">
        <header className="glass-panel-header flex shrink-0 flex-wrap items-center justify-between gap-3 px-5 py-4">
          <div className="flex min-w-0 items-center gap-3">
            {selected && <HButton size="sm" onClick={goBack}><ArrowLeftIcon className="size-4" /> {tr('返回日志列表')}</HButton>}
            <div className="min-w-0">
              <DialogTitle className="flex items-center gap-2 text-base font-bold text-zinc-900 dark:text-white"><ChartBarIcon className="size-5" /> {tr(selected ? '追踪日志分析器' : 'XJBHouse 日志分析')}</DialogTitle>
              <p className={'mt-0.5 truncate text-[11px] ' + muted}>{selected ? selected.file + '  ·  ' + tr(selected.origin ? originNames[selected.origin] : '手动导入') + '  ·  ' + (selected.session.version ?? tr('版本未知')) : tr('XJBHouse 驱动日志优先 · 无需启动 SteamVR · 只读原始日志')}</p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {!selected && <HButton size="sm" disabled={busy} onClick={() => void refresh()}><ArrowPathIcon className={'size-4 ' + (busy ? 'animate-spin' : '')} /> {tr('刷新')}</HButton>}
            <HButton size="sm" disabled={!native || !listing?.directory} onClick={() => void locate(undefined, selected?.origin ?? origin)}><FolderOpenIcon className="size-4" /> {tr('打开日志目录')}</HButton>
            {selected && !selected.imported && <HButton size="sm" onClick={() => void locate(selected.file, selected.origin ?? origin)}><DocumentTextIcon className="size-4" /> {tr('定位原始文件')}</HButton>}
            {selected?.path && <HButton size="sm" onClick={() => void copyPath(selected.path!)} title={selected.path}>{tr('复制路径')}</HButton>}
            <HButton size="sm" variant="ghost" onClick={onClose} title={tr('关闭日志分析器')}><XMarkIcon className="size-5" /></HButton>
          </div>
        </header>
        {error && <div role="alert" className="mx-5 mt-3 rounded-lg bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">{tr(error)}</div>}
        {!selected ? <div className="min-h-0 flex-1 overflow-auto px-5 py-4">
          <div className="mb-4 flex flex-wrap gap-2 rounded-xl border border-zinc-900/10 bg-zinc-900/[0.025] p-2 dark:border-white/10 dark:bg-white/[0.025]" role="group" aria-label={tr('日志来源')}>
            {sourceOrder.map(source => <HButton key={source} variant={source===origin?'primary':'secondary'} size="sm" onClick={() => switchOrigin(source)}>{tr(originNames[source])}{tr(source==='xjbhouse'?'（默认）':source==='steamvr'?'（补充）':'')}</HButton>)}
          </div>
          <div className="mb-3 flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 flex-1">
              <h3 className="text-sm font-bold text-zinc-800 dark:text-white">{tr('选择原始日志文件')}</h3>
              <div className={'mt-1 break-all text-[11px] select-text ' + muted}>{listing?.directory ?? tr(native ? '尚未找到 '+originNames[origin]+'目录' : '浏览器预览：请手动导入原始日志')}</div>
              {listing && <div className="mt-2 flex flex-wrap gap-1.5"><HBadge tone="sky">{tr('本机')} {listing.files.length} {tr('个文件')}</HBadge><HBadge>{msg(origin === 'steamvr' ? '{0} 个进程会话' : '{0} 个驱动会话', totalSessions)}</HBadge><HBadge>{trackingSessions} {tr('个追踪会话')}</HBadge></div>}
            </div>
            <HButton size="sm" disabled={busy} onClick={() => fileInput.current?.click()}><DocumentTextIcon className="size-4" /> {tr('导入日志文件')}</HButton>
            <input ref={fileInput} type="file" accept=".txt,.log,text/plain" className="hidden" onChange={e => { const f=e.target.files?.[0]; e.target.value=''; if(f) void importFile(f); }} />
          </div>
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <select className={classInput} aria-label={tr('文件类型')} value={category} onChange={e => {setCategory(e.target.value as LogKind|'all');setExpanded(null);}}>
              <option value="all">{tr('全部日志（')}{allFiles.length}）</option>
              {(Object.entries(logKindNames) as [LogKind,string][]).map(([k,title]) => <option key={k} value={k}>{tr(title)}（{allFiles.filter(f => f.kind===k).length}）</option>)}
            </select>
            <input className={classInput + ' min-w-[180px]'} value={search} placeholder={tr('搜索文件名，如 vrserver')} aria-label={tr('搜索日志文件名')} onChange={e => {setSearch(e.target.value);setExpanded(null);}} />
            <label className="flex items-center gap-2 text-xs">{tr('日期')}<input type="date" className={classInput} value={date} onChange={e => {setDate(e.target.value);setExpanded(null);}} /></label>
            {(date || search || category !== 'all') && <HButton size="xs" onClick={() => {setDate('');setSearch('');setCategory('all');setExpanded(null);}}>{tr('清除筛选')}</HButton>}
            <span className={'ml-auto text-xs ' + muted}>{tr('显示')} {rows.length} {tr('个文件')}</span>
          </div>
          {busy && <div className="mb-3 flex items-center gap-2 text-xs"><ArrowPathIcon className="size-4 animate-spin" /> {tr('正在读取原始日志…')}</div>}
          {rows.length ? <Table headers={['真实日志文件 / 大小', '文件内实际时间范围', '类型', '会话数', '操作']}>
            {rows.map(f => {
              const first = fullStart(f.sessions), last = fullEnd(f.sessions), isExpanded = expanded === f.key;
              return <React.Fragment key={f.key}>
                <tr className={rowClass}>
                  <td className={column}>
                    <div className="max-w-[320px] whitespace-normal break-all font-mono font-semibold text-zinc-800 dark:text-white" title={f.path ?? f.file}>{f.file}</div>
                    <div className={'mt-1 text-[10px] ' + muted}>{tr(f.imported ? '手动导入' : '本机文件')} · {bytesText(f.bytes)}{tr(f.file.includes('.previous.') ? ' · 轮转历史' : '')}</div>
                    {f.error && <div className="mt-1 max-w-[310px] whitespace-normal text-[10px] text-amber-700 dark:text-amber-300">{tr(f.error)}</div>}
                  </td>
                  <td className={column}>{first ? <><div>{formatLogTime(first)}</div><div className={muted}>{tr('至')} {formatLogTime(last)}</div></> : <span className={muted}>{tr('无可识别时间')}</span>}</td>
                  <td className={column}><HBadge tone={f.kind==='tracking'?'sky':f.kind==='compositor'?'indigo':'zinc'}>{tr(logKindNames[f.kind])}</HBadge></td>
                  <td className={column}>{tr(date ? f.filtered.length + ' / ' + f.sessions.length : f.sessions.length)}</td>
                  <td className={column}><div className="flex flex-wrap gap-1.5">
                    <HButton variant="primary" size="sm" disabled={busy || !f.filtered.length} onClick={() => f.filtered.length === 1 ? void openLog(f,f.filtered[0]) : setExpanded(isExpanded?null:f.key)}>
                      {tr(f.filtered.length > 1 ? (isExpanded ? '收起会话' : '选择会话') : '分析')}
                    </HButton>
                    {f.path && <><HButton size="sm" onClick={() => void locate(f.file, f.origin ?? origin)} title={f.path}><FolderOpenIcon className="size-4" /> {tr('定位文件')}</HButton><HButton size="xs" onClick={() => void copyPath(f.path!)} title={f.path}>{tr('复制路径')}</HButton></>}
                  </div></td>
                </tr>
                {isExpanded && f.filtered.length > 1 && <tr className={rowClass}><td colSpan={5} className="bg-zinc-900/[0.035] px-4 py-3 dark:bg-white/[0.025]">
                  <div className="mb-2 flex items-center justify-between"><b className="text-xs">{tr('该文件内的')} {f.filtered.length} {tr('个会话（最新优先）')}</b><span className={'text-[10px] ' + muted}>{tr('选择实际发生的时间段')}</span></div>
                  <div className="max-h-[325px] overflow-auto rounded-lg border border-zinc-900/10 dark:border-white/10">
                    {f.filtered.map((s,i) => <div key={s.start+':'+s.pid+':'+i} className="flex flex-wrap items-center gap-2 border-b border-zinc-900/[0.07] px-3 py-2 last:border-0 dark:border-white/[0.07]">
                      <span className="min-w-[295px] font-mono text-[11px]">{formatLogTime(s.start)} — {formatLogTime(s.end)}</span>
                      <HBadge tone={s.partial?'amber':'zinc'}>{tr(sessionTitle(s,f.kind))}</HBadge>
                      <span className={'text-[11px] ' + muted}>{duration(s)} · {s.driver ? tr('驱动') + ' ' + (s.version ?? tr('未知')) : 'PID ' + (s.pid ?? tr('未知'))}</span>
                      <HButton className="ml-auto" size="xs" variant="primary" disabled={busy} onClick={() => void openLog(f,s)}>{tr('分析此会话')}</HButton>
                    </div>)}
                  </div>
                </td></tr>}
              </React.Fragment>;
            })}
          </Table> : !busy && <Empty>{tr(date || search || category !== 'all' ? '没有匹配的日志文件' : '没有可读取的日志。可尝试刷新、切换日志来源或手动导入。')}</Empty>}
          <div className={box + ' mt-4 text-xs leading-relaxed ' + muted}>
            {tr(origin === 'steamvr' ? '查追踪问题选 vrserver，查画面帧耗时选 vrcompositor。' : '可分析已有的驱动日志，已覆盖的记录无法恢复。')}
            {tr(date && ' 当前仅分析所选日期，点「完整会话」查看全部时段。')}
          </div>
        </div> : active && <div className="flex min-h-0 flex-1 flex-col">
          <div className="shrink-0 space-y-2 border-b border-zinc-900/10 px-5 py-3 dark:border-white/10">
            {selected.path && <p className={'select-text break-all text-[10px] ' + muted}>{selected.path}</p>}
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="font-semibold">{tr('分析范围')}</span><span className={muted}>{formatLogTime(active.start)} — {formatLogTime(active.end)}</span>
              <label className="ml-auto flex items-center gap-1.5">{tr('开始')} <input aria-label={tr('分析开始时间')} disabled={busy} className={classInput} type="datetime-local" value={rangeStart} onChange={e => setRangeStart(e.target.value)} /></label>
              <label className="flex items-center gap-1.5">{tr('结束')} <input aria-label={tr('分析结束时间')} disabled={busy} className={classInput} type="datetime-local" value={rangeEnd} onChange={e => setRangeEnd(e.target.value)} /></label>
              <HButton size="xs" disabled={busy} onClick={() => void applyRange()}>{tr(busy ? '正在分析…' : '应用')}</HButton>
              <HButton size="xs" disabled={busy} onClick={() => void applyRange(true)}>{tr('完整会话')}</HButton>
            </div>
            <div className="flex flex-wrap gap-1.5" role="tablist" aria-label={tr('日志分析分类')}>
              {activeTabs.map(t => <button key={t.id} role="tab" aria-selected={tab === t.id} onClick={() => setTab(t.id)} className={'rounded-lg px-3 py-2 text-xs font-semibold transition-colors ' + (tab === t.id ? 'bg-zinc-900/10 text-zinc-900 dark:bg-white/15 dark:text-white' : 'text-zinc-500 hover:bg-zinc-900/5 dark:text-zinc-400 dark:hover:bg-white/5')}>{tr(t.title)}</button>)}
            </div>
          </div>
          <div className="min-h-0 flex-1 overflow-auto px-5 py-4">
            {report && <>
              {tab==='overview' && <Overview report={report} />}{tab==='optical' && <Optical report={report} />}{tab==='wireless' && <Wireless report={report} />}
              {tab==='bases' && <Bases report={report} />}{tab==='events' && <Events key={report.start+':'+report.end} report={report} />}
            </>}
            {general && <GeneralViewer key={general.start+':'+general.end} report={general} kind={selected.kind} tab={tab} />}
          </div>
          <footer className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-zinc-900/10 px-5 py-3 dark:border-white/10">
            <span className={'text-xs ' + muted}>{tr(report ? '周期统计仅计入完整时段。' : '同一故障可能产生多条记录。')}</span>
            <div className="flex items-center gap-2">
              <label className="flex items-center gap-1.5 text-xs">
                <input type="checkbox" checked={anonymous} onChange={e => setAnonymous(e.target.checked)} />
                {tr(report ? '隐藏设备序列号' : '隐藏原文和应用名')}
              </label>
              <ControlHelp
                label="报告隐私"
                text={report
                  ? '复制或导出时，用代号替换识别到的设备序列号和基站编号。分享前请再次检查报告。'
                  : '复制或导出时省略原始消息和应用名。取消勾选后，报告可能包含本机路径等个人信息。'}
              />
              <HButton size="sm" disabled={busy} onClick={() => void doExport(true)}>{tr('复制报告')}</HButton>
              <HButton size="sm" disabled={busy} variant="primary" onClick={() => void doExport(false)}><ArrowDownTrayIcon className="size-4" /> {tr('导出报告')}</HButton>
            </div>
          </footer>
        </div>}
      </DialogPanel>
    </div>
  </Dialog>;
}
