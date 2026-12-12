import {
  analyzeSteamLog, indexSteamLog, parseLogTime, splitImportedLog, wallNumber,
  type DeviceSummary, type ImportedSession, type SelectedSteamLog, type SteamReport, type SteamSession,
} from './steamvrLog.ts';
import { analyzeGeneralSteamLog, logKind, type GeneralReport, type LogKind } from './steamvrGeneralLog.ts';

export type DisplayDevice = Omit<DeviceSummary, 'lights' | 'links'> & {
  lightCount: number; linkCount: number; utilizationTrend: number[]; lossTrend: number[];
};
export type DisplayReport = Omit<SteamReport, 'devices'> & { devices: DisplayDevice[] };
export type LogRequest =
  | { type: 'import'; file: File }
  | { type: 'open'; date: string; source: { file: File; index: number } | { data: SelectedSteamLog; name: string } }
  | { type: 'range'; start: string; end: string };
type Analysis = { report: DisplayReport | null; general: GeneralReport | null };
export type LogResponse =
  | { type: 'import'; kind: LogKind; sessions: SteamSession[] }
  | ({ type: 'analysis'; session: SteamSession; kind: LogKind } & Analysis);

// Send the same 120 bucket peaks shown by the charts, not thousands of unused
// window objects. The underlying event evidence and exact totals stay intact.
function peaks(values: number[]): number[] {
  const bucket = Math.max(1, Math.ceil(values.length / 120));
  const sampled: number[] = [];
  for (let i = 0; i < values.length; i += bucket) sampled.push(Math.max(...values.slice(i, i + bucket)));
  return sampled;
}

function forDisplay(report: SteamReport): DisplayReport {
  return { ...report, devices: report.devices.map(({ lights, links, ...fields }) => ({
    ...fields, lightCount: lights.length, linkCount: links.length,
    utilizationTrend: peaks(lights.filter(l => l.frames > 0).map(l => l.used / l.frames * 100)),
    lossTrend: peaks(links.map(l => l.loss)),
  })) };
}

function prepare(data: SelectedSteamLog, kind: LogKind) {
  const { session, roles } = data;
  if (kind === 'tracking') {
    const rows = indexSteamLog(data.text);
    return (start: string, end: string): Analysis =>
      ({ report: forDisplay(analyzeSteamLog(rows, session, roles, start, end)), general: null });
  }

  // Preserve source order and PID-to-application mappings before the selected
  // range. The compositor parser still owns its cumulative snapshot boundaries.
  const lines: { time: number; raw: string; context: boolean }[] = [];
  for (const raw of data.text.split(/\r?\n/)) {
    const time = parseLogTime(raw);
    if (time !== null) lines.push({ time, raw, context: /\] - (?:External connection from |Process )/.test(raw) });
  }
  return (start: string, end: string): Analysis => {
    const from = wallNumber(start), to = wallNumber(end);
    const text = lines.filter(l => l.time <= to && (l.time >= from || l.context)).map(l => l.raw).join('\n');
    return { report: null, general: analyzeGeneralSteamLog(text, session, start, end) };
  };
}

async function readFile(file: File) {
  if (file.size > 128 * 1024 * 1024) throw new Error('单个日志文件不能超过 128 MB');
  const sessions = splitImportedLog(await file.text());
  if (!sessions.length) throw new Error('没有找到可识别的日期时间戳，请选择 XJBHouse 或 SteamVR 文本日志');
  return sessions;
}

// One instance per dialog worker. Keep only the import awaiting selection or
// the index of the selected session. The main thread retains the source File.
export class SteamLogSession {
  private imported?: ImportedSession[];
  private active?: { session: SteamSession; kind: LogKind; read: ReturnType<typeof prepare>; full?: Analysis };

  async run(request: LogRequest): Promise<LogResponse> {
    if (request.type === 'import') {
      this.imported = await readFile(request.file);
      this.active = undefined;
      return { type: 'import', kind: logKind(request.file.name, this.imported[0].text),
        sessions: this.imported.map(({ text, ...session }) => session) };
    }
    if (request.type === 'open') {
      const { source } = request;
      if ('data' in source) {
        const kind = logKind(source.name);
        this.active = { session: source.data.session, kind, read: prepare(source.data, kind) };
      } else {
        const entry = (this.imported ?? await readFile(source.file))[source.index];
        if (!entry) throw new Error('未找到所选会话，请重新导入日志');
        const { text, ...session } = entry;
        const kind = logKind(source.file.name, text);
        this.active = { session, kind, read: prepare({ session, text, roles: {} }, kind) };
      }
      this.imported = undefined;
    }
    if (!this.active) throw new Error('请返回列表重新选择日志会话');
    const { session, kind, read } = this.active;
    const start = request.type === 'range' ? request.start : request.date ? request.date + 'T00:00:00.000' : session.start;
    const end = request.type === 'range' ? request.end : request.date ? request.date + 'T23:59:59.999' : session.end;
    const full = start === session.start && end === session.end;
    const result = full ? this.active.full ??= read(start, end) : read(start, end);
    return { type: 'analysis', session, kind, ...result };
  }
}
