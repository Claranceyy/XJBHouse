import type { LogRequest, LogResponse, SteamLogSession } from './steamvrLogSession.ts';

// A dialog issues one job at a time. Closing it or changing the source cancels
// CPU work as well as the caller's promise, including while the worker loads.
export class SteamLogClient {
  private worker?: Worker;
  private fallback?: SteamLogSession;
  private reject?: (reason: Error) => void;
  private disposed = false;

  constructor() {
    try {
      this.worker = new Worker(new URL('./steamvrLog.worker.ts', import.meta.url), { type: 'module' });
    } catch {
      // Keep the reader usable in webviews where module workers are unavailable.
    }
  }

  private async runLocally(request: LogRequest) {
    const { SteamLogSession } = await import('./steamvrLogSession.ts');
    if (this.disposed) throw new Error('日志分析已取消');
    this.fallback ??= new SteamLogSession();
    return this.fallback.run(request);
  }

  run(request: LogRequest): Promise<LogResponse> {
    const worker = this.worker;
    if (!worker) return this.runLocally(request);
    if (this.reject) return Promise.reject(new Error('请等待上一次日志分析完成'));
    return new Promise<LogResponse>((resolve, reject) => {
      this.reject = reject;
      worker.onmessage = ({ data }: MessageEvent<{ result: LogResponse } | { error: string }>) => {
        if ('error' in data) reject(new Error(data.error));
        else resolve(data.result);
      };
      worker.onerror = e => {
        e.preventDefault();
        if (this.disposed) return;
        worker.terminate();
        this.worker = undefined;
        resolve(this.runLocally(request));
      };
      worker.onmessageerror = () => reject(new Error('无法读取日志分析结果'));
      worker.postMessage(request);
    }).finally(() => {
      worker.onmessage = worker.onerror = worker.onmessageerror = null;
      this.reject = undefined;
    });
  }

  dispose() {
    this.disposed = true;
    this.worker?.terminate();
    this.worker = undefined;
    this.fallback = undefined;
    this.reject?.(new Error('日志分析已取消'));
  }
}
