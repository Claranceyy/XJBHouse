import { formatLogTime, num, parseLogTime, wallNumber, type SteamSession } from './steamvrLog.ts';

export type LogKind = 'tracking' | 'compositor' | 'other';
export const logKindNames: Record<LogKind, string> = {
  tracking: '追踪主日志', compositor: '合成器性能', other: '应用 / 组件',
};
export function logKind(file: string, text?: string): LogKind {
  if (/^(?:openhouse|xjbhouse)(?:\..+)?\.(?:txt|log)$/i.test(file)) return 'tracking';
  if (/^vrserver(?:\..+)?\.(?:txt|log)$/i.test(file)) return 'tracking';
  if (/^vrcompositor(?:\..+)?\.(?:txt|log)$/i.test(file)) return 'compositor';
  // A component log can embed a vrserver startup marker without being the main server log.
  if (/^(?:vrclient_|vrmonitor|vrstartup|vrdashboard|vrwebhelper|vrsharedresourcemanager|driver_)/i.test(file)) return 'other';
  if (text && / - vrserver \d+\S* startup with PID=| - lighthouse:.*(?:Resetting tracking:|light diagnostics \()|\[(?:INFO|WARN)\]\s+(?:openhouse|xjbhouse)\s+\d\S*: liblh session started|\[(?:INFO|WARN)\]\s+LHR-[\da-f]+:.*(?:Resetting tracking:|light diagnostics \()/im.test(text)) return 'tracking';
  if (text && / - vrcompositor \d+\S* startup with PID=| - Cumulative stats for pid:/m.test(text)) return 'compositor';
  return 'other';
}
export interface GeneralEvent {
  time: number; level: 'error' | 'warning' | 'diagnostic'; category: string; message: string;
}
export interface PerformanceSnapshot {
  time: number; pid: number; application: string | null;
  presents: number | null; dropped: number | null; reprojected: number | null;
  targetFps: number | null; appCpuMs: number | null; appGpuMs: number | null;
  compositorCpuMs: number | null; compositorGpuMs: number | null;
  timeoutCount: number | null;
}
export interface GeneralReport {
  start: number; end: number; entries: number; warnings: number; errors: number;
  diagnostics: number; acquireTimeouts: number; categories: { category: string; count: number }[];
  events: GeneralEvent[]; snapshots: PerformanceSnapshot[];
}
const categoryFor = (message: string) => {
  if (/WaitForAcquire timed out|frame.*(?:timeout|timed out)/i.test(message)) return '合成器 / 帧同步超时';
  if (/\bexception\b|crash|fatal error/i.test(message)) return '进程异常';
  if (/PoseUpdated|invalid pose|tracking|lighthouse/i.test(message)) return '追踪 / 姿态 / 驱动';
  if (/sharedresource|pipe|connection|connect|IPC/i.test(message)) return '连接 / IPC';
  if (/manifest|binding|action set/i.test(message)) return '应用清单 / 输入绑定';
  if (/audio|sound/i.test(message)) return '音频';
  if (/D3D|DXGI|GPU|Vulkan|texture|render/i.test(message)) return '渲染 / 图形';
  if (/USB|HID/i.test(message)) return 'USB / HID';
  return '其他日志警告';
};

export function analyzeGeneralSteamLog(
  text: string, session: SteamSession, filterStart = session.start, filterEnd = session.end,
): GeneralReport {
  const start = Math.max(wallNumber(session.start), wallNumber(filterStart));
  const end = Math.min(wallNumber(session.end), wallNumber(filterEnd));
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) throw new Error('无效的分析时间范围');
  let entries = 0, warnings = 0, errors = 0, diagnostics = 0, acquireTimeouts = 0;
  const events: GeneralEvent[] = [], snapshots: PerformanceSnapshot[] = [];
  const groups = new Map<string, number>(), names = new Map<number, string>();
  let active: PerformanceSnapshot | null = null;
  const seen = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const time = parseLogTime(line);
    if (time === null || time > end) continue;
    const payload = /\[([^\]]+)\] - (.*)$/.exec(line);
    if (!payload) continue;
    const [, level, message] = payload;
    // Identify app from its own connection line, never guess it from PID across sessions.
    const connection = /^External connection from (.+) (\d+)$/.exec(message);
    if (connection) names.set(+connection[2], connection[1].split(/[\\/]/).pop() || connection[1]);
    const process = /^Process (.+) \((\d+)\) (?:dis)?connected\b/.exec(message);
    if (process) names.set(+process[2], process[1]);
    if (time < start) continue;

    entries++;
    const key = time + '|' + level + '|' + message;
    const outer = level.toLowerCase();
    const inner = /^lighthouse:\s*\[([A-Z]+)\]/.exec(message)?.[1];
    const diagnostic = /\bException [\da-f]{8}\b|WaitForAcquire timed out/i.test(message);
    const severity: GeneralEvent['level'] | null =
      outer === 'error' || inner === 'ERROR' || inner === 'ERR' ? 'error' :
      outer === 'warning' || outer === 'warn' || inner === 'WARN' ? 'warning' :
      diagnostic ? 'diagnostic' : null;
    if (severity && !seen.has(key)) {
      seen.add(key);
      if (/WaitForAcquire timed out/i.test(message)) acquireTimeouts++;
      if (severity === 'warning') warnings++;
      else if (severity === 'error') errors++;
      else diagnostics++;
      const category = categoryFor(message);
      groups.set(category, (groups.get(category) ?? 0) + 1);
      events.push({ time, level: severity, category, message });
    }

    // Compositor cumulative statistics are snapshots, not deltas. Do not sum repeated
    // blocks for the same application or reinterpret a timestamp filter as actual frame totals.
    let m = /^Cumulative stats for pid:\s*(\d+)/.exec(message);
    if (m) {
      const pid = +m[1];
      active = { time, pid, application: names.get(pid) ?? null, presents: null, dropped: null, reprojected: null,
        targetFps: null, appCpuMs: null, appGpuMs: null, compositorCpuMs: null, compositorGpuMs: null, timeoutCount: null };
      snapshots.push(active);
      continue;
    }
    if (!active || time - active.time > 2000) { active = null; continue; }
    if ((m = /^Total\.+\s*(\d+) presents\.\s*(\d+) dropped\.\s*(\d+) reprojected/.exec(message))) {
      active.presents = +m[1]; active.dropped = +m[2]; active.reprojected = +m[3];
    } else if ((m = /^Game Info\.+FPS Average Target\s*([\d.]+)\s+ApplicationTime CPU:\s*([\d.]+)ms\s*\/\s*GPU:\s*([\d.]+)ms/.exec(message))) {
      active.targetFps = +m[1]; active.appCpuMs = +m[2]; active.appGpuMs = +m[3];
    } else if ((m = /^Compositor Time\.+CPU:\s*([\d.]+)ms\s*\/\s*GPU:\s*([\d.]+)ms/.exec(message))) {
      active.compositorCpuMs = +m[1]; active.compositorGpuMs = +m[2];
    } else if ((m = /^Timed out\.\s*(\d+) total/.exec(message))) active.timeoutCount = +m[1];
  }
  return {start, end, entries, warnings, errors, diagnostics, acquireTimeouts,
    categories: [...groups].map(([category,count]) => ({category,count})).sort((a,b) => b.count - a.count),
    events, snapshots: snapshots.filter(s => s.presents !== null || s.targetFps !== null)};
}

export const reprojection = (s: PerformanceSnapshot): number | null =>
  s.presents && s.reprojected !== null ? s.reprojected / s.presents * 100 : null;

export function exportGeneralReport(r: GeneralReport, session: SteamSession, kind: LogKind, anonymous = true,
  tr: (text: string) => string = text => text,
): string {
  const out = ['XJBHouse · SteamVR ' + tr(logKindNames[kind]) + tr('报告'),
    tr('范围（日志本地时钟）：') + formatLogTime(r.start) + ' — ' + formatLogTime(r.end),
    tr('版本：') + (session.version ?? tr('未知')), tr('时间戳记录 ') + r.entries + tr(' 条；WARN ') + r.warnings + '；ERROR ' + r.errors + tr('；其他诊断 ') + r.diagnostics,
    tr('注意：日志级别不代表独立故障次数。光学 / 无线丢追分析请使用 vrserver 主日志。'),
    '', tr('关键记录分类'), ...r.categories.map(c => tr(c.category) + '：' + c.count),
    '', tr('合成器累计快照（不同快照不相加）')];
  for (const s of r.snapshots) out.push(formatLogTime(s.time) + ' PID ' + s.pid + (s.application && !anonymous ? ' ' + s.application : '') +
    '；presents ' + (s.presents ?? '—') + '；dropped ' + (s.dropped ?? '—') + '；reprojected ' + num(reprojection(s), 2, '%') +
    tr('；目标 FPS ') + num(s.targetFps, 0) + tr('；应用 CPU/GPU ') + num(s.appCpuMs, 3, 'ms') + '/' + num(s.appGpuMs, 3, 'ms'));
  if (!anonymous) out.push('', tr('日志原文（可能包含本机路径或其他私人信息）'), ...r.events.map(e => formatLogTime(e.time) + ' [' + e.level + '] ' + e.message));
  else out.push('', tr('已隐藏原始消息、应用名称及路径信息。如需原始证据，请在资源管理器定位原始文件。'));
  return out.join('\r\n');
}
