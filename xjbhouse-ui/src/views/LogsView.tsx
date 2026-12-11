import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowDownTrayIcon,
  ChartBarIcon,
  ArrowPathIcon,
  FolderOpenIcon,
  PauseIcon,
  PlayIcon,
  TrashIcon,
} from '@heroicons/react/20/solid';
import { sendTelemetryCmd, exportDiagnosticBundle, openDiagnosticBundle, type DiagnosticBundleResult } from '../backend';
import { SteamVrLogAnalyzer } from '../components/SteamVrLogAnalyzer';
import { HBadge, HButton, HCard, HSwitch } from '../components/ui';
import type { TelemetryLog } from '../types';

export function LogsView({
  logs,
  onClearLogs,
  toast,
}: {
  logs: TelemetryLog[];
  onClearLogs: () => void;
  toast: (msg: string, err?: boolean) => void;
}) {
  const [showDebug, setShowDebug] = useState(false);
  const [showSteamVr, setShowSteamVr] = useState(false);
  const [paused, setPaused] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [lastZip, setLastZip] = useState<DiagnosticBundleResult | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const safeLogs = Array.isArray(logs) ? logs : [];
  const visibleLogs = (
    showDebug ? safeLogs : safeLogs.filter((l) => (l?.level ?? '').toLowerCase() !== 'debug')
  ).slice(-350);

  useEffect(() => {
    if (!paused && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [visibleLogs.length, paused]);

  return (
    <div className="flex h-full flex-col">
      <HCard className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="glass-panel-header flex shrink-0 flex-wrap items-center justify-between gap-2.5 px-4 py-2.5">
          <div className="flex items-center gap-3.5">
            <span className="text-[13.5px] font-bold text-zinc-900 dark:text-white">
              实时诊断日志
            </span>
            <HBadge tone="zinc">{visibleLogs.length} 条</HBadge>
            <div className="flex items-center gap-2 text-xs font-medium text-zinc-700 dark:text-zinc-200">
              <span>显示 DEBUG</span>
              <HSwitch ariaLabel="显示 DEBUG 日志" checked={showDebug} onChange={setShowDebug} />
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <HButton variant="secondary" size="sm" onClick={() => setShowSteamVr(true)}>
              <ChartBarIcon className="size-3.5" />
              XJBHouse 日志分析
            </HButton>
            <HButton variant="secondary" size="sm" onClick={() => setPaused((p) => !p)}>
              {paused ? (
                <PlayIcon className="size-3.5 text-emerald-600/90 dark:text-emerald-400/90" />
              ) : (
                <PauseIcon className="size-3.5 text-zinc-500 dark:text-zinc-400" />
              )}
              {paused ? '继续滚动' : '暂停滚动'}
            </HButton>
            <HButton variant="secondary" size="sm" onClick={onClearLogs}>
              <TrashIcon className="size-3.5 text-zinc-500 dark:text-zinc-400" />
              清空视图
            </HButton>
            <HButton
              variant="secondary"
              size="xs"
              title="保留原有驱动报告功能（SteamVR 在线时，可能包含最新录制及追踪配置）"
              onClick={async () => {
                try { await sendTelemetryCmd({cmd:'saveReport'}); toast('已请求驱动生成含录制的原始报告'); }
                catch(e){toast(String(e),true);}
              }}
            >
              含录制报告
            </HButton>
            <HButton
              variant="primary"
              size="sm"
              disabled={exporting}
              title="本地导出所有相关日志和诊断快照；包含设备序列号及本机路径，分享前请核对"
              onClick={async () => {
                if(exporting)return;
                setExporting(true);
                try {
                  const report=await exportDiagnosticBundle(safeLogs);
                  setLastZip(report);
                  toast('诊断 ZIP 已保存：'+report.included+' 个原始文件'+(report.skipped?'，'+report.skipped+' 项需关注':''));
                } catch(e){toast('导出失败：'+String(e),true);}
                finally{setExporting(false);}
              }}
            >
              {exporting ? <ArrowPathIcon className="size-3.5 animate-spin" /> : <ArrowDownTrayIcon className="size-3.5" />}
              {exporting?'正在打包…':'导出诊断包 (.zip)'}
            </HButton>
            <HButton size="sm" variant="secondary" onClick={async()=>{
              try{const path=await openDiagnosticBundle(lastZip?.fileName);toast('已定位：'+path);}
              catch(e){toast(String(e),true);}
            }}>
              <FolderOpenIcon className="size-3.5" /> 打开 ZIP 位置
            </HButton>
          </div>
        </div>

        <div className="shrink-0 border-b border-zinc-900/[0.06] px-4 py-1.5 text-[10.5px] text-zinc-500 dark:border-white/[0.06] dark:text-zinc-400">
          诊断数据统一存放在 XJBHouse 日志目录 / reports；ZIP 仅在本地生成，含原始日志及追踪配置，请核对后分享。
          {lastZip && <span className="ml-2 font-mono break-all text-zinc-700 dark:text-zinc-200">最近：{lastZip.fileName} · {(lastZip.bytes/1024/1024).toFixed(2)} MB</span>}
        </div>
        <div
          ref={scrollRef}
          className="glass-well min-h-0 flex-1 overflow-y-auto border-0 py-3.5 pr-4 pl-2 font-mono text-xs leading-relaxed"
        >
          {visibleLogs.length === 0 ? (
            <div className="pl-3 text-zinc-400 dark:text-zinc-500">暂无日志输出</div>
          ) : (
            visibleLogs.map((l, idx) => {
              const dt = Number.isFinite(l?.t)
                ? l.t >= 1_000_000_000
                  ? new Date(l.t * 1000).toLocaleTimeString('zh-CN', { hour12: false })
                  : (() => {
                      const totalSec = Math.max(0, Math.floor(l.t));
                      const hh = Math.floor(totalSec / 3600);
                      const mm = Math.floor((totalSec % 3600) / 60);
                      const ss = totalSec % 60;
                      const pad = (n: number) => String(n).padStart(2, '0');
                      return `+${pad(hh)}:${pad(mm)}:${pad(ss)}`;
                    })()
                : '--:--:--';
              const lvl = (l?.level ?? 'INFO').toUpperCase();
              const lvlCls =
                lvl === 'ERROR' || lvl === 'ERR'
                  ? 'text-rose-700/90 dark:text-rose-400'
                  : lvl === 'WARN' || lvl === 'WARNING'
                    ? 'text-amber-700/90 dark:text-amber-300'
                    : lvl === 'DEBUG'
                      ? 'text-zinc-400 dark:text-zinc-500'
                      : 'text-zinc-700 dark:xjb-accent-text';
              return (
                <div
                  key={idx}
                  className="grid grid-cols-[36px_minmax(0,1fr)] gap-2.5 py-0.5"
                >
                  <span
                    aria-hidden="true"
                    className="text-right text-[11px] tabular-nums text-zinc-400/75 select-none dark:text-zinc-600"
                  >
                    {idx + 1}
                  </span>
                  <div className="min-w-0 break-words">
                    <span className="text-zinc-400 dark:text-zinc-500">[{dt}]</span>{' '}
                    <span className={`font-semibold ${lvlCls}`}>[{lvl}]</span>{' '}
                    <span className="text-zinc-500 dark:text-violet-300/80">
                      {l?.serial ?? 'XJBHouse'}:
                    </span>{' '}
                    <span className="text-zinc-800 dark:text-zinc-200">{l?.text ?? ''}</span>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </HCard>
      {showSteamVr && <SteamVrLogAnalyzer open={showSteamVr} onClose={() => setShowSteamVr(false)} toast={toast} />}
    </div>
  );
}
