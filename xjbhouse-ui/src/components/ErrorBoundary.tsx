import { tr } from '../i18n';
import React from 'react';
import { appendDiagnosticMessages } from '../backend';
import { ArrowPathIcon, ExclamationTriangleIcon } from '@heroicons/react/20/solid';

export interface ErrorBoundaryProps {
  children: React.ReactNode;
  scope?: 'app' | 'view';
  resetKey?: string | number;
  title?: string;
  onError?: (error: Error, info: React.ErrorInfo) => void;
}

interface ErrorBoundaryState {
  hasError: boolean;
  error: Error | null;
  componentStack: string;
}

export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  public state: ErrorBoundaryState = {
    hasError: false,
    error: null,
    componentStack: '',
  };

  public static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    return {
      hasError: true,
      error,
    };
  }

  public componentDidCatch(error: Error, info: React.ErrorInfo): void {
    this.setState({
      error,
      componentStack: info?.componentStack ?? '',
    });
    console.error('[XJBHouse ErrorBoundary]', error, info?.componentStack);
    appendDiagnosticMessages([{level:'error',text:'ErrorBoundary '+(this.props.scope??'app')+': '+(error.stack??error.message)+'\\n'+(info.componentStack??'')}]);
    this.props.onError?.(error, info);
  }

  public componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false, error: null, componentStack: '' });
    }
  }

  private handleReset = (): void => {
    this.setState({ hasError: false, error: null, componentStack: '' });
  };

  public render(): React.ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    const scope = this.props.scope ?? 'app';
    const title = this.props.title ?? (scope === 'app' ? '界面渲染发生异常' : '当前页面渲染异常');
    const message = this.state.error?.message || String(this.state.error || '未知渲染错误');
    const details = [this.state.error?.stack, this.state.componentStack].filter(Boolean).join('\n\n');

    return (
      <div
        role="alert"
        className={
          scope === 'app'
            ? 'flex h-screen w-screen items-center justify-center bg-zinc-50 p-6 text-zinc-900 dark:bg-zinc-950 dark:text-zinc-100'
            : 'flex h-full min-h-[280px] w-full items-center justify-center p-6 text-zinc-900 dark:text-zinc-100'
        }
      >
        <div className="w-full max-w-lg space-y-4 rounded-2xl border border-zinc-900/12 bg-white/95 p-6 shadow-xl dark:border-white/12 dark:bg-zinc-900/95">
          <div className="flex items-start gap-3">
            <div className="mt-0.5 flex size-10 shrink-0 items-center justify-center rounded-xl bg-rose-500/12 text-rose-600 ring-1 ring-inset ring-rose-500/25 dark:bg-rose-400/12 dark:text-rose-300 dark:ring-rose-400/25">
              <ExclamationTriangleIcon className="size-5" />
            </div>
            <div className="min-w-0 space-y-1">
              <h2 className="text-base font-bold tracking-tight text-zinc-950 dark:text-white">
                {tr(title)}
              </h2>
              <p className="text-xs leading-relaxed text-zinc-600 dark:text-zinc-400">
                {tr('前端组件在处理实时状态时遇到了未预期错误。底层定位驱动与设备配置不受影响，可点击下方按钮尝试恢复界面。')}
              </p>
            </div>
          </div>

          <div className="rounded-xl bg-rose-500/[0.08] px-3.5 py-2.5 font-mono text-xs break-words text-rose-900 ring-1 ring-inset ring-rose-500/20 dark:bg-rose-400/[0.08] dark:text-rose-200 dark:ring-rose-400/20">
            {tr(message)}
          </div>

          {details && (
            <details className="rounded-xl border border-zinc-900/10 bg-zinc-950/[0.03] px-3.5 py-2.5 text-xs dark:border-white/10 dark:bg-black/30">
              <summary className="cursor-pointer font-medium text-zinc-600 select-none hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-200">
                {tr('查看错误详情')}
              </summary>
              <pre className="mt-2 max-h-44 overflow-auto font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-all text-zinc-700 dark:text-zinc-300">
                {details}
              </pre>
            </details>
          )}

          <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
            {scope === 'app' && (
              <button
                type="button"
                onClick={() => window.location.reload()}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl border border-zinc-900/12 bg-white px-3.5 py-2 text-xs font-semibold text-zinc-700 transition-colors hover:bg-zinc-100 dark:border-white/12 dark:bg-zinc-800 dark:text-zinc-200 dark:hover:bg-zinc-700"
              >
                {tr('重新加载窗口')}
              </button>
            )}
            <button
              type="button"
              onClick={this.handleReset}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl bg-zinc-900 px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-zinc-800 dark:bg-white dark:text-zinc-950 dark:hover:bg-zinc-200"
            >
              <ArrowPathIcon className="size-3.5" />
              {tr('重试恢复界面')}
            </button>
          </div>
        </div>
      </div>
    );
  }
}
