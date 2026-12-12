import type { JobStatus } from '../types';

type ReadStatus = (params: Record<string, unknown>) => Promise<JobStatus>;
type StartJob = () => Promise<JobStatus>;
type Listener = (progress: JobStatus) => void;
type Timing = { delay?: (ms: number) => Promise<void>; readTimeout?: number };

export const JOB_BUSY = '正在核对上一项硬件任务，请稍后再试。';
const RETRYING = '暂时无法读取进度，正在重试查询。请勿拔出设备、断电或退出程序。';
const UNCONFIRMED = '未收到本次任务的完成结果。请先核对设备状态和固件版本，再决定是否重试。';

function snapshot(raw: JobStatus, previous?: JobStatus): JobStatus {
  const id = raw?.jobId;
  const offset = raw?.logOffset ?? 0;
  if (typeof raw?.running !== 'boolean' || typeof raw.finished !== 'boolean' ||
      typeof raw.ok !== 'boolean' || (raw.running && raw.finished) || (raw.ok && !raw.finished) ||
      !Number.isFinite(raw.progress) || typeof raw.statusText !== 'string' || typeof raw.error !== 'string' ||
      !Array.isArray(raw.logs) || !raw.logs.every(line => typeof line === 'string') ||
      (id !== undefined && (!Number.isSafeInteger(id) || id < 0 || (id === 0 && (raw.running || raw.finished)))) ||
      !Number.isSafeInteger(offset) || offset < 0) {
    throw new Error('后台返回的任务状态无效');
  }
  if (!offset) return raw;
  if (!id || id !== previous?.jobId || offset !== previous.logs.length) {
    throw new Error('后台任务日志不连续');
  }
  return { ...raw, logOffset: 0, logs: raw.logs.length ? [...previous.logs, ...raw.logs] : previous.logs };
}

/** One poll loop per WebView. Native code remains the sole owner of the hardware lock. */
export function createJobObserver(read: ReadStatus, timing: Timing = {}) {
  const delay = timing.delay ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  let pending: Promise<JobStatus | null> | undefined;
  let latest: JobStatus | undefined;
  const listeners = new Set<Listener>();

  function notify(listener: Listener, job: JobStatus) {
    // A view that failed to render must not terminate observation of a hardware operation.
    try { listener(job); } catch (err) { console.error(err); }
  }

  function publish(job: JobStatus) {
    if (latest && job.logs === latest.logs && job.progress === latest.progress &&
        job.statusText === latest.statusText && job.error === latest.error) return;
    latest = job;
    for (const listener of listeners) notify(listener, job);
  }

  async function query(previous?: JobStatus) {
    const params = previous?.jobId ? { jobId: previous.jobId, logOffset: previous.logs.length } : {};
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // Only the read may time out. Never resend a hardware command.
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('任务状态查询超时')), timing.readTimeout ?? 5000);
      });
      return snapshot(await Promise.race([read(params), deadline]), previous);
    } finally {
      clearTimeout(timer);
    }
  }

  async function follow(start?: StartJob): Promise<JobStatus | null> {
    let current: JobStatus | undefined;
    let startFailure: Error | undefined;
    if (start) {
      // A start can still be waiting on native preflight. Keep the guard and wait for its reply.
      const slowStart = setTimeout(() => publish({
        running: true, finished: false, ok: false, progress: 0, logs: [], error: '',
        statusText: '正在确认任务是否已开始。请勿拔出设备或退出程序。',
      }), 5000);
      try {
        current = snapshot(await start());
        if (current.finished) return current;
        if (!current.running) throw new Error('未收到任务启动回执');
        publish(current);
      } catch (err) {
        // A lost start acknowledgement is ambiguous. Check for a running job before unlocking.
        startFailure = err instanceof Error ? err : new Error(String(err));
        current = undefined;
      } finally {
        clearTimeout(slowStart);
      }
    }
    let retryMs = 0;
    let inactiveReplies = 0;
    let probeFailures = 0;
    for (;;) {
      if (current || retryMs) await delay(retryMs || 300);
      let next: JobStatus | undefined;
      try {
        next = await query(retryMs ? undefined : current);
      } catch {
        // Retry a full snapshot after a transport error or malformed delta.
      }
      if (!start && !current && !next) {
        // A read-only probe has neither submitted a command nor observed a running job.
        // Missing bridges and versions without job.status must not strand the entire UI.
        if (++probeFailures >= 3) throw new Error('暂时无法查询设备操作进度，请勿拔出设备。稍后再试，若仍失败请查看「日志」。');
        retryMs = 500;
        continue;
      }
      if (!next || startFailure || (current && (next.jobId !== current.jobId || (!next.running && !next.finished)))) {
        // Never apply another job's completion or logs to this operation. A missing terminal
        // receipt can only end observation after multiple *valid* non-running snapshots.
        inactiveReplies = next && !next.running ? inactiveReplies + 1 : 0;
        if (inactiveReplies >= 3) throw startFailure ?? new Error(UNCONFIRMED);
        if (!retryMs) {
          publish({
            jobId: current?.jobId, running: true, finished: false, ok: false,
            progress: current?.progress ?? 0, statusText: RETRYING, error: '', logs: current?.logs ?? [],
          });
        }
        retryMs = Math.min(2000, retryMs ? retryMs * 2 : 500);
        continue;
      }
      // A probe on page load or after a view closes must not replay the last completed job.
      if (!current && !next.running) return null;
      if (next.finished) return next;
      current = next;
      retryMs = 0;
      inactiveReplies = 0;
      publish(current);
    }
  }

  function observe(onProgress: Listener, start?: StartJob) {
    listeners.add(onProgress);
    if (latest) notify(onProgress, latest);
    pending ??= Promise.resolve().then(() => follow(start)).finally(() => {
      pending = undefined;
      latest = undefined;
      listeners.clear();
    });
    return pending;
  }

  return {
    get busy() { return pending !== undefined; },
    observe: (onProgress: Listener) => observe(onProgress),
    async run(start: StartJob, onProgress: Listener): Promise<JobStatus> {
      if (pending) throw new Error(JOB_BUSY);
      const result = await observe(onProgress, start);
      if (!result) throw new Error(UNCONFIRMED);
      return result;
    },
  };
}
