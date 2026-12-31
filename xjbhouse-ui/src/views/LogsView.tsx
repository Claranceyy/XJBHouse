import { DriverReport } from '../components/TrackingTools';
import { hasTauri } from '../runtime';
import { tr, useLocale } from '../i18n';
import { ControlHelp } from '../components/ControlHelp';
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

const logMetadataColor = 'text-zinc-600 dark:text-zinc-400';

export function LogsView({
  settings,
  logs,
  onClearLogs,
  toast,
}: {
  settings: import('../types').TelemetryState['settings'];
  logs: TelemetryLog[];
  onClearLogs: () => void;
  toast: (msg: string, err?: boolean) => void;
}) {
  const locale = useLocale();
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
  }, [logs, showDebug, paused]);

  return (
    <div className="diagnostic-log flex h-full flex-col">
      <HCard className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="glass-panel-header flex shrink-0 flex-wrap items-center justify-between gap-2.5 px-4 py-2.5">
          <div className="flex items-center gap-3.5">
            <span className="text-[13.5px] font-bold text-zinc-900 dark:text-white">
              {tr('实时诊断日志')}
            </span>
            <HBadge tone="zinc">{visibleLogs.length} {tr('条')}</HBadge>
            <div className="flex items-center gap-2 text-xs font-medium text-zinc-700 dark:text-zinc-200">
              <span>{tr('调试日志')}</span>
              <ControlHelp label="调试日志" text="显示更多排查问题用的 DEBUG 消息。只影响这里显示的内容。" />
              <HSwitch ariaLabel="调试日志" checked={showDebug} onChange={setShowDebug} />
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <HButton variant="secondary" size="sm" onClick={() => setShowSteamVr(true)}>
              <ChartBarIcon className="size-3.5" />
              {tr('XJBHouse 日志分析')}
            </HButton>
            <HButton variant="secondary" size="sm" onClick={() => setPaused((p) => !p)}>
              {paused ? (
                <PlayIcon className="size-3.5 text-emerald-600/90 dark:text-emerald-400/90" />
              ) : (
                <PauseIcon className="size-3.5 text-zinc-500 dark:text-zinc-400" />
              )}
              {tr(paused ? '继续滚动' : '暂停滚动')}
            </HButton>
            <HButton variant="secondary" size="sm" onClick={onClearLogs}>
              <TrashIcon className="size-3.5 text-zinc-500 dark:text-zinc-400" />
              {tr('清空视图')}
            </HButton>
            <HButton
              variant="secondary"
              size="xs"
              disabled={!settings || settings.reportBusy === true}
              title={tr('请驱动生成报告，可能包含近期录制和追踪配置。分享前请检查内容。')}
              onClick={async () => {
                try { await sendTelemetryCmd({cmd:'saveReport'}, true); toast('已请求驱动生成报告，录制内容以实际文件为准'); }
                catch(e){toast(String(e),true);}
              }}
            >
              {tr('生成驱动报告')}
            </HButton>
            <DriverReport settings={settings} toast={toast} />
            <HButton
              variant="primary"
              size="sm"
              disabled={exporting}
              title={tr('将日志和诊断信息打包到本机。分享前请检查设备序列号和文件路径。')}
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
              {tr(exporting?'正在打包…':'导出诊断包 (.zip)')}
            </HButton>
            <HButton size="sm" variant="secondary" onClick={async()=>{
              try{const path=await openDiagnosticBundle(lastZip?.fileName);toast('已定位：'+path);}
              catch(e){toast(String(e),true);}
            }}>
              <FolderOpenIcon className="size-3.5" /> {tr('打开 ZIP 位置')}
            </HButton>
          </div>
        </div>

        <div className="shrink-0 border-b border-zinc-900/[0.06] px-4 py-1.5 text-xs text-zinc-500 dark:border-white/[0.06] dark:text-zinc-400">
          {tr('诊断包仅存本机。分享前请检查序列号、路径和追踪配置。')}
          {lastZip && <span className="ml-2 font-mono break-all text-zinc-700 dark:text-zinc-200">{tr('最近：')}{lastZip.fileName} · {(lastZip.bytes/1024/1024).toFixed(2)} MB</span>}
        </div>
        <div
          ref={scrollRef}
          className="glass-well min-h-0 flex-1 overflow-y-auto border-0 py-3.5 pr-4 pl-2 font-mono text-xs leading-relaxed"
        >
          {visibleLogs.length === 0 ? (
            <div className={`pl-3 ${logMetadataColor}`}>{tr('暂无日志输出')}</div>
          ) : (
            visibleLogs.map((l, idx) => {
              const dt = Number.isFinite(l?.t)
                ? l.t >= 1_000_000_000
                  ? new Date(l.t * 1000).toLocaleTimeString(locale, { hour12: false })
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
                  ? 'text-rose-700 dark:text-rose-400'
                  : lvl === 'WARN' || lvl === 'WARNING'
                    ? 'text-amber-800 dark:text-amber-300'
                    : lvl === 'DEBUG'
                      ? logMetadataColor
                      : 'text-zinc-700 dark:text-sky-300';
              return (
                <div
                  key={idx}
                  className="grid grid-cols-[36px_minmax(0,1fr)] gap-2.5 py-0.5"
                >
                  <span
                    aria-hidden="true"
                    className={`text-right text-[11px] tabular-nums select-none ${logMetadataColor}`}
                  >
                    {idx + 1}
                  </span>
                  <div className="min-w-0 break-words">
                    <span className={logMetadataColor}>[{dt}]</span>{' '}
                    <span className={`font-semibold ${lvlCls}`}>[{lvl}]</span>{' '}
                    <span className="text-zinc-600 dark:text-violet-300/80">
                      {l?.serial ?? 'XJBHouse'}:
                    </span>{' '}
                    <span className="text-zinc-800 dark:text-zinc-200">{hasTauri() ? l?.text : tr(l?.text)}</span>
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
