import { tr } from '../i18n';
import React, { useEffect, useRef } from 'react';
import {
  ArrowPathIcon,
  CheckCircleIcon,
  StopIcon,
} from '@heroicons/react/20/solid';
import { HBadge, PixelBrandMark } from './ui';
import type { TelemetryState } from '../types';

export interface CalibDoneBanner {
  mode: 'static' | 'continuous';
  rmsErrorMm: number;
  axisCoveragePct: number;
  qualityGrade: string;
  elapsedSec: number;
}

export function formatCalibElapsed(sec: number): string {
  const clamped = Math.max(0, Number.isFinite(sec) ? sec : 0);
  const mins = Math.floor(clamped / 60);
  const rem = clamped - mins * 60;
  const whole = Math.floor(rem);
  const tenths = Math.floor((rem - whole) * 10);
  return `${String(mins).padStart(2, '0')}:${String(whole).padStart(2, '0')}.${tenths}`;
}

export function CalibrationStage({
  variant = 'desktop',
  appVersion,
  prepCountdown,
  countdownStartMs,
  countdownTotalMs,
  pendingKind,
  sc,
  isContinuousOn,
  samplePct,
  calibElapsedSec,
  staticRefLabel,
  staticTargetLabel,
  isStaticRefHmd,
  doneBanner,
  onCancelCountdown,
  onCancelStatic,
  onResetMount,
  onStopContinuous,
  onMinimize,
  onCloseDone,
}: {
  variant?: 'vr' | 'desktop';
  appVersion?: string;
  prepCountdown: number;
  countdownStartMs: number;
  countdownTotalMs: number;
  pendingKind: 'static' | 'continuous_reset';
  sc: TelemetryState['spaceCalib'];
  isContinuousOn: boolean;
  samplePct: number;
  calibElapsedSec: number;
  staticRefLabel: string;
  staticTargetLabel: string;
  isStaticRefHmd: boolean;
  doneBanner: CalibDoneBanner | null;
  onCancelCountdown: () => void;
  onCancelStatic: () => void;
  onResetMount: () => void;
  onStopContinuous: () => void;
  onMinimize: () => void;
  onCloseDone: () => void;
}) {
  const isVr = variant === 'vr';
  const ringR = 134;
  const ringC = 2 * Math.PI * ringR;
  const countdownRingRef = useRef<SVGCircleElement | null>(null);
  const countdownHeadRef = useRef<SVGGElement | null>(null);
  const isCountdownActive = prepCountdown > 0;

  // Native display refresh-rate (60/120/144Hz+) countdown arc & glowing head dot with zero React re-renders
  useEffect(() => {
    if (!isCountdownActive) return;
    const totalMs = Math.max(1000, countdownTotalMs);
    let rafId = 0;

    const updateFrame = () => {
      const elapsed = Math.max(0, performance.now() - countdownStartMs);
      const remainFrac = Math.max(0, Math.min(1, (totalMs - elapsed) / totalMs));
      if (countdownRingRef.current) {
        countdownRingRef.current.style.strokeDashoffset = String(ringC * (1 - remainFrac));
      }
      if (countdownHeadRef.current) {
        const angleDeg = -90 + remainFrac * 360;
        countdownHeadRef.current.setAttribute('transform', `rotate(${angleDeg.toFixed(2)} 160 160)`);
        countdownHeadRef.current.style.opacity = remainFrac > 0.015 ? '1' : '0';
      }
      if (remainFrac > 0) {
        rafId = window.requestAnimationFrame(updateFrame);
      }
    };

    updateFrame();
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, [isCountdownActive, countdownStartMs, countdownTotalMs, ringC]);

  const containerCls = isVr
    ? 'relative z-10 flex h-full w-full flex-col justify-between px-6 py-4'
    : 'glass-card relative flex h-full min-h-[540px] w-full flex-col justify-between overflow-hidden rounded-2xl px-6 py-5';

  // Phase 1: Full-Stage Prep Countdown (5-4-3-2-1 / 3-2-1)
  if (isCountdownActive) {
    const isCont = pendingKind === 'continuous_reset';
    const initElapsed = Math.max(0, performance.now() - countdownStartMs);
    const initRemain = Math.max(0, Math.min(1, (Math.max(1000, countdownTotalMs) - initElapsed) / Math.max(1000, countdownTotalMs)));
    const initDashOffset = ringC * (1 - initRemain);
    const initHeadAngle = -90 + initRemain * 360;
    return (
      <div className={containerCls}>
        {/* Top bar */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            {isVr && <PixelBrandMark className="size-9 shrink-0" />}
            <div className="flex items-center gap-2.5">
              {isVr && <span className="text-lg font-bold text-white">XJBHouse VR</span>}
              {isVr && appVersion && (
                <span className="xjb-val-pill rounded-md px-2 py-0.5 font-mono text-xs font-semibold">
                  v{appVersion}
                </span>
              )}
              <HBadge tone="amber" dot className="px-3 py-1 text-xs font-bold">
                {tr(isCont ? '连续支架学习 · 准备倒计时' : '单次空间校准 · 准备倒计时')}
              </HBadge>
            </div>
          </div>

          <div
            className={`glass-well flex items-center gap-2.5 rounded-xl px-4 py-1.5 ${
              isVr ? 'py-2 text-sm' : 'text-xs'
            }`}
          >
            <span className="text-zinc-500 dark:text-zinc-400">{tr('参考')}</span>
            <span className="font-bold text-zinc-900 dark:text-white">{tr(staticRefLabel)}</span>
            <span className="text-[var(--xjb-accent)]">↔</span>
            <span className="text-zinc-500 dark:text-zinc-400">{tr('目标')}</span>
            <span className="font-bold text-zinc-900 dark:text-white">{tr(staticTargetLabel)}</span>
          </div>
        </div>

        {/* Center Hero Countdown Ring */}
        <div className="flex flex-1 flex-col items-center justify-center gap-5 py-2">
          <div
            className={`relative flex items-center justify-center ${
              isVr ? 'size-[330px]' : 'size-[250px] xl:size-[284px]'
            }`}
          >
            <div
              className="vr-calib-pulse pointer-events-none absolute inset-6 rounded-full"
              style={{
                background:
                  'radial-gradient(circle, rgba(var(--xjb-accent-rgb), 0.28) 0%, rgba(var(--xjb-accent-rgb), 0) 70%)',
              }}
            />
            <svg viewBox="0 0 320 320" className="size-full overflow-visible">
              <circle
                cx="160"
                cy="160"
                r="150"
                fill="none"
                stroke="rgba(var(--xjb-accent-rgb), 0.28)"
                strokeWidth="2"
                strokeDasharray="6 10"
                className="vr-calib-spin"
              />
              <circle
                cx="160"
                cy="160"
                r={ringR}
                className={
                  isVr
                    ? 'fill-[#090d16]/58 stroke-white/10'
                    : 'fill-white/75 stroke-zinc-900/10 dark:fill-[#090d16]/60 dark:stroke-white/10'
                }
                strokeWidth="12"
              />
              <circle
                key={`ripple-${prepCountdown}`}
                cx="160"
                cy="160"
                r={ringR}
                fill="none"
                stroke="var(--xjb-accent)"
                strokeWidth="3"
                className="vr-calib-ripple"
              />
              <circle
                ref={countdownRingRef}
                cx="160"
                cy="160"
                r={ringR}
                fill="none"
                stroke="var(--xjb-accent)"
                strokeWidth="12"
                strokeLinecap="round"
                strokeDasharray={ringC}
                transform="rotate(-90 160 160)"
                style={{
                  strokeDashoffset: initDashOffset,
                  filter: 'drop-shadow(0 0 12px rgba(var(--xjb-accent-rgb), 0.85))',
                }}
              />
              <g ref={countdownHeadRef} transform={`rotate(${initHeadAngle.toFixed(2)} 160 160)`}>
                <circle
                  cx={160 + ringR}
                  cy="160"
                  r="6"
                  fill="#ffffff"
                  style={{ filter: 'drop-shadow(0 0 8px rgba(var(--xjb-accent-rgb), 0.95))' }}
                />
              </g>
            </svg>
            <div className="absolute inset-0 flex flex-col items-center justify-center">
              <span
                key={prepCountdown}
                className={`vr-calib-pop font-mono leading-none font-black tabular-nums ${
                  isVr
                    ? 'text-[138px] text-white'
                    : 'text-[104px] text-zinc-950 xl:text-[118px] dark:text-white'
                }`}
                style={{ textShadow: '0 0 32px rgba(var(--xjb-accent-rgb), 0.55)' }}
              >
                {prepCountdown}
              </span>
              <span
                className={`mt-2 font-bold tracking-widest ${
                  isVr
                    ? 'text-lg text-zinc-300'
                    : 'text-sm text-zinc-600 xl:text-base dark:text-zinc-300'
                }`}
              >
                {tr('秒后开始采样')}
              </span>
            </div>
          </div>

          <div
            className={`max-w-[780px] rounded-2xl border border-amber-500/35 bg-amber-500/10 text-center dark:border-amber-400/35 ${
              isVr ? 'glass-card px-7 py-4' : 'px-6 py-3'
            }`}
          >
            <div
              className={`font-extrabold ${
                isVr
                  ? 'text-[22px] text-amber-100'
                  : 'text-base text-amber-950 xl:text-lg dark:text-amber-100'
              }`}
            >
              {tr(isCont || isStaticRefHmd
                ? '保持追踪器与头显相对固定，倒计时结束后缓慢左右转头、抬头低头与歪头'
                : '将手柄与追踪器紧贴捏牢，倒计时结束后在胸前缓慢三轴翻腕画 8 字')}
            </div>
          </div>
        </div>

        {/* Bottom Cancel Button */}
        <div className="flex justify-center pb-1">
          <button
            type="button"
            onClick={onCancelCountdown}
            className={`inline-flex cursor-pointer items-center justify-center gap-2.5 rounded-2xl bg-rose-600 font-extrabold text-white shadow-[0_10px_28px_-6px_rgba(225,29,72,0.65)] transition-colors hover:bg-rose-500 ${
              isVr
                ? 'min-h-[64px] min-w-[280px] px-8 text-[19px]'
                : 'min-h-[48px] min-w-[220px] px-7 text-[15px]'
            }`}
          >
            <StopIcon className={isVr ? 'size-6 shrink-0' : 'size-5 shrink-0'} />
            <span>{tr('取消校准倒计时')}</span>
          </button>
        </div>
      </div>
    );
  }

  // Phase 3: Full-Stage Completion Card
  if (doneBanner) {
    const gradeLabel =
      doneBanner.qualityGrade === 'excellent'
        ? '极佳'
        : doneBanner.qualityGrade === 'good'
          ? '良好'
          : doneBanner.qualityGrade === 'fair'
            ? '一般'
            : '已完成';
    return (
      <div
        className={`${containerCls} items-center justify-center ${
          isVr ? 'gap-7 px-8 py-6' : 'gap-6 px-8 py-6'
        }`}
      >
        <div className="flex flex-col items-center gap-3">
          <div
            className={`flex items-center justify-center rounded-full bg-emerald-500/18 ring-4 ring-emerald-500/55 shadow-[0_0_44px_-4px_rgba(52,211,153,0.55)] dark:ring-emerald-400/60 ${
              isVr ? 'size-28' : 'size-22'
            }`}
          >
            <CheckCircleIcon
              className={
                isVr
                  ? 'size-16 text-emerald-300'
                  : 'size-12 text-emerald-600 dark:text-emerald-300'
              }
            />
          </div>
          <div
            className={`font-black tracking-tight ${
              isVr ? 'text-[40px] text-white' : 'text-3xl text-zinc-950 dark:text-white'
            }`}
          >
            {tr('空间校准完成')}
          </div>
        </div>

        <div className="grid w-full max-w-[740px] grid-cols-3 gap-4">
          <div className="glass-well flex flex-col items-center rounded-2xl px-5 py-4">
            <span className="text-xs font-semibold text-zinc-500 dark:text-zinc-400">
              {tr('拟合误差（RMS）')}
            </span>
            <span
              className={`mt-2 font-mono font-black tabular-nums text-emerald-600 dark:text-emerald-300 ${
                isVr ? 'text-[38px]' : 'text-3xl'
              }`}
            >
              {Number.isFinite(doneBanner.rmsErrorMm) ? doneBanner.rmsErrorMm.toFixed(2) : '0.00'}
              <span className="ml-1 text-base font-bold text-zinc-500 dark:text-zinc-400">mm</span>
            </span>
          </div>
          <div className="glass-well flex flex-col items-center rounded-2xl px-5 py-4">
            <span className="text-xs font-semibold text-zinc-500 dark:text-zinc-400">
              {tr('转动方向与质量')}
            </span>
            <span
              className={`mt-2 font-mono font-black tabular-nums ${
                isVr ? 'text-[38px] text-white' : 'text-3xl text-zinc-950 dark:text-white'
              }`}
            >
              {tr(doneBanner.axisCoveragePct >= 0 && Number.isFinite(doneBanner.axisCoveragePct)
                ? `${Math.round(doneBanner.axisCoveragePct)}%`
                : gradeLabel)}
            </span>
          </div>
          <div className="glass-well flex flex-col items-center rounded-2xl px-5 py-4">
            <span className="text-xs font-semibold text-zinc-500 dark:text-zinc-400">
              {tr('本次校准用时')}
            </span>
            <span
              className={`mt-2 font-mono font-black tabular-nums text-sky-600 dark:text-cyan-300 ${
                isVr ? 'text-[38px]' : 'text-3xl'
              }`}
            >
              {Number.isFinite(doneBanner.elapsedSec) ? doneBanner.elapsedSec.toFixed(1) : '0.0'}
              <span className="ml-1 text-base font-bold text-zinc-500 dark:text-zinc-400">s</span>
            </span>
          </div>
        </div>

        <button
          type="button"
          onClick={onCloseDone}
          className={`xjb-btn-primary inline-flex cursor-pointer items-center justify-center gap-2 rounded-2xl font-extrabold ${
            isVr
              ? 'min-h-[62px] min-w-[260px] px-8 text-[18px]'
              : 'min-h-[48px] min-w-[220px] px-7 text-[15px]'
          }`}
        >
          <span>{tr('立即返回面板')}</span>
        </button>
      </div>
    );
  }

  // Phase 2: Active Sampling / Computing / Continuous Mount Learning
  const isComputing = sc?.state === 'computing';
  const isFrozenCoasting = sc?.state === 'frozen_coasting';
  const isLearning = isContinuousOn && (sc?.state === 'learning_mount' || isFrozenCoasting);
  const collected = sc?.samplesCollected ?? 0;
  const target = sc?.samplesTarget ?? (isLearning ? 90 : 150);
  const pct = Math.max(0, Math.min(100, samplePct));
  const dashOffset = ringC * (1 - pct / 100);
  const needsWarning = Boolean(sc?.needsMultiAxisHint || isFrozenCoasting);
  const ringStroke = isFrozenCoasting
    ? '#fb7185'
    : needsWarning
      ? '#fbbf24'
      : 'var(--xjb-accent)';

  const stageTitle = isComputing
    ? '正在计算校准结果'
    : isFrozenCoasting
      ? '采样暂停，请回到基站视野内'
      : isLearning
        ? '正在测量追踪器相对头显的位置'
        : '正在记录不同方向的动作';

  const guidanceText = isFrozenCoasting
    ? '请保持设备相对位置不变，移回基站能看到的位置。恢复追踪后将继续采样。'
    : sc?.qualityHint ||
      (isLearning || isStaticRefHmd
        ? '请缓慢左右转头、抬头低头，再向两侧歪头。'
        : '请握紧手柄和追踪器，在胸前缓慢翻转手腕，画小「8」字。');

  return (
    <div className={containerCls}>
      {/* Top status header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          {isVr && <PixelBrandMark className="size-9 shrink-0" />}
          {isVr && <span className="text-lg font-bold text-white">XJBHouse VR</span>}
          <HBadge
            tone={isFrozenCoasting ? 'rose' : needsWarning ? 'amber' : 'emerald'}
            dot
            className={isVr ? 'px-3.5 py-1 text-sm font-bold' : 'px-3 py-1 text-xs font-bold'}
          >
            {tr(stageTitle)}
          </HBadge>
        </div>

        <div
          className={`glass-well flex items-center gap-2.5 rounded-xl px-4 ${
            isVr ? 'py-2 text-sm' : 'py-1.5 text-xs'
          }`}
        >
          <span className="text-zinc-500 dark:text-zinc-400">{tr('参考')}</span>
          <span className="font-bold text-zinc-900 dark:text-white">{tr(staticRefLabel)}</span>
          <span className="text-[var(--xjb-accent)]">↔</span>
          <span className="text-zinc-500 dark:text-zinc-400">{tr('目标')}</span>
          <span className="font-bold text-zinc-900 dark:text-white">{tr(staticTargetLabel)}</span>
        </div>
      </div>

      {/* Main Split Calibration Telemetry Hero */}
      <div
        className={`flex flex-1 flex-wrap items-center justify-center py-2 ${
          isVr ? 'gap-12 px-4' : 'gap-8 px-2 xl:gap-12'
        }`}
      >
        {/* Left: Giant Dual-Ring Animated Progress Gauge + Sample Counter */}
        <div
          className={`relative flex shrink-0 items-center justify-center ${
            isVr ? 'size-[360px]' : 'size-[268px] xl:size-[310px]'
          }`}
        >
          <div
            className="vr-calib-pulse pointer-events-none absolute inset-4 rounded-full"
            style={{
              background: needsWarning
                ? 'radial-gradient(circle, rgba(251, 191, 36, 0.22) 0%, rgba(251, 191, 36, 0) 70%)'
                : 'radial-gradient(circle, rgba(var(--xjb-accent-rgb), 0.24) 0%, rgba(var(--xjb-accent-rgb), 0) 70%)',
            }}
          />
          <svg viewBox="0 0 320 320" className="size-full overflow-visible">
            <circle
              cx="160"
              cy="160"
              r="152"
              fill="none"
              stroke={needsWarning ? 'rgba(251,191,36,0.35)' : 'rgba(var(--xjb-accent-rgb), 0.35)'}
              strokeWidth="2.5"
              strokeDasharray="10 12"
              className="vr-calib-spin"
            />
            <circle
              cx="160"
              cy="160"
              r="114"
              fill="none"
              className={`vr-calib-spin-rev ${
                isVr ? 'stroke-white/12' : 'stroke-zinc-900/12 dark:stroke-white/12'
              }`}
              strokeWidth="1.5"
              strokeDasharray="3 9"
            />
            <circle
              cx="160"
              cy="160"
              r={ringR}
              className={
                isVr
                  ? 'fill-[#090d16]/62 stroke-white/10'
                  : 'fill-white/75 stroke-zinc-900/10 dark:fill-[#090d16]/62 dark:stroke-white/10'
              }
              strokeWidth="14"
            />
            <circle
              cx="160"
              cy="160"
              r={ringR}
              fill="none"
              stroke={ringStroke}
              strokeWidth="14"
              strokeLinecap="round"
              strokeDasharray={ringC}
              strokeDashoffset={dashOffset}
              transform="rotate(-90 160 160)"
              style={{
                transition: 'stroke-dashoffset 240ms cubic-bezier(0.22, 1, 0.36, 1)',
                filter: needsWarning
                  ? 'drop-shadow(0 0 12px rgba(251,191,36,0.75))'
                  : 'drop-shadow(0 0 14px rgba(var(--xjb-accent-rgb), 0.85))',
              }}
            />
          </svg>
          <div className="absolute inset-0 flex flex-col items-center justify-center text-center">
            <span
              className={`font-mono leading-none font-black tabular-nums ${
                isVr
                  ? 'text-[76px] text-white'
                  : 'text-[58px] text-zinc-950 xl:text-[66px] dark:text-white'
              }`}
            >
              {Math.round(pct)}
              <span
                className={`font-bold text-zinc-400 ${
                  isVr ? 'text-[34px]' : 'text-[26px] xl:text-[30px]'
                }`}
              >
                %
              </span>
            </span>
            <div
              className={`mt-2.5 rounded-xl px-3.5 py-1 font-mono leading-none font-extrabold tabular-nums ring-1 ${
                isVr
                  ? 'bg-white/[0.08] text-[26px] text-white ring-white/15'
                  : 'bg-zinc-900/[0.06] text-lg text-zinc-900 ring-zinc-900/12 xl:text-xl dark:bg-white/[0.08] dark:text-white dark:ring-white/15'
              }`}
            >
              {collected}
              <span className="mx-1 text-zinc-400">/</span>
              {target}
            </div>
          </div>
        </div>

        {/* Right: Elapsed Stopwatch + Real-time Motion Cue + Controls */}
        <div
          className={`flex w-full flex-col ${
            isVr ? 'max-w-[580px] gap-5' : 'max-w-[520px] gap-4'
          }`}
        >
          {/* Stopwatch + Progress Strip */}
          <div
            className={`flex items-center justify-between rounded-2xl ${
              isVr ? 'glass-card px-6 py-5' : 'glass-well px-5 py-4'
            }`}
          >
            <div
              className={`font-mono leading-none font-black tabular-nums ${
                isVr
                  ? 'text-[56px] text-white'
                  : 'text-[42px] text-zinc-950 xl:text-[48px] dark:text-white'
              }`}
            >
              {formatCalibElapsed(calibElapsedSec)}
            </div>
            <HBadge
              tone={isFrozenCoasting ? 'rose' : needsWarning ? 'amber' : 'sky'}
              dot
              className={
                isVr ? 'px-3.5 py-1.5 text-base font-bold' : 'px-3 py-1 text-sm font-bold'
              }
            >
              {tr(isComputing
                ? '计算中'
                : isFrozenCoasting
                  ? '遮挡暂停'
                  : needsWarning
                    ? (isLearning || isStaticRefHmd ? '请抬头低头、左右歪头' : '请换方向翻转手腕')
                    : '采样良好')}
            </HBadge>
          </div>

          {/* Real-time Motion Guidance Card */}
          <div
            className={`rounded-2xl ring-2 ring-inset transition-colors ${
              isVr ? 'px-6 py-5' : 'px-5 py-4'
            } ${
              isFrozenCoasting
                ? 'bg-rose-500/15 text-rose-900 ring-rose-500/45 dark:text-rose-100 dark:ring-rose-400/55'
                : needsWarning
                  ? 'bg-amber-500/15 text-amber-950 ring-amber-500/45 dark:text-amber-100 dark:ring-amber-400/55'
                  : 'bg-sky-500/12 text-sky-950 ring-sky-500/35 dark:text-sky-100 dark:ring-sky-400/40'
            }`}
          >
            <div
              className={`leading-snug font-extrabold ${
                isVr ? 'text-[22px]' : 'text-base xl:text-lg'
              }`}
            >
              {tr(guidanceText)}
            </div>
          </div>

          {/* Action Buttons */}
          {isLearning ? (
            <div className="grid grid-cols-3 gap-2.5">
              <button
                type="button"
                onClick={onResetMount}
                className={`glass-well inline-flex cursor-pointer items-center justify-center gap-2 rounded-2xl px-4 font-bold transition-colors ${
                  isVr
                    ? 'min-h-[62px] text-[17px] text-white hover:border-white/30'
                    : 'min-h-[48px] text-sm text-zinc-900 hover:bg-zinc-900/[0.06] dark:text-white dark:hover:border-white/30'
                }`}
              >
                <ArrowPathIcon className={isVr ? 'size-5 shrink-0' : 'size-4 shrink-0'} />
                <span>{tr('重新采样')}</span>
              </button>
              <button
                type="button"
                onClick={onMinimize}
                className={`glass-well inline-flex cursor-pointer items-center justify-center gap-2 rounded-2xl px-4 font-bold transition-colors ${
                  isVr
                    ? 'min-h-[62px] text-[17px] text-zinc-200 hover:border-white/30'
                    : 'min-h-[48px] text-sm text-zinc-700 hover:bg-zinc-900/[0.06] dark:text-zinc-200 dark:hover:border-white/30'
                }`}
              >
                <span>{tr('在后台继续')}</span>
              </button>
              <button
                type="button"
                onClick={onStopContinuous}
                className={`inline-flex cursor-pointer items-center justify-center gap-2 rounded-2xl bg-rose-600 px-4 font-bold text-white shadow-[0_8px_24px_-6px_rgba(225,29,72,0.65)] hover:bg-rose-500 ${
                  isVr ? 'min-h-[62px] text-[17px]' : 'min-h-[48px] text-sm'
                }`}
              >
                <StopIcon className={isVr ? 'size-5 shrink-0' : 'size-4 shrink-0'} />
                <span>{tr('停止连续校准')}</span>
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={onCancelStatic}
              className={`inline-flex w-full cursor-pointer items-center justify-center gap-2.5 rounded-2xl bg-rose-600 font-extrabold text-white shadow-[0_10px_30px_-6px_rgba(225,29,72,0.7)] transition-colors hover:bg-rose-500 ${
                isVr
                  ? 'min-h-[64px] px-8 text-[19px]'
                  : 'min-h-[50px] px-6 text-[15px]'
              }`}
            >
              <StopIcon className={isVr ? 'size-6 shrink-0' : 'size-5 shrink-0'} />
              <span>{tr('取消本次校准')}</span>
            </button>
          )}
        </div>
      </div>

      {/* Bottom linear progress bar */}
      <div className="pb-0.5">
        <div className="relative h-2.5 w-full overflow-hidden rounded-full bg-zinc-900/10 dark:bg-white/10">
          <div
            className="h-full rounded-full transition-all duration-150"
            style={{
              width: `${pct}%`,
              background: isFrozenCoasting
                ? '#fb7185'
                : needsWarning
                  ? '#fbbf24'
                  : 'var(--xjb-accent)',
            }}
          />
          <div className="pixel-segment-overlay absolute inset-0" />
        </div>
      </div>
    </div>
  );
}
