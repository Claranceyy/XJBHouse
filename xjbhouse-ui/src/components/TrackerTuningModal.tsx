import React, { useEffect, useMemo, useState } from 'react';
import { Dialog, DialogBackdrop, DialogPanel, DialogTitle } from '@headlessui/react';
import {
  AdjustmentsHorizontalIcon,
  ArrowUturnLeftIcon,
  XMarkIcon,
} from '@heroicons/react/20/solid';
import {
  TRACKING_DIMENSIONS,
  TRACKING_SCOPE_NOTICE,
  exemptTrackingValue,
  TRACKING_PRESETS,
  clampTrackingPercent,
  clearDeviceTrackingTuning,
  driverSupportsIndependentSliders as checkSupportsIndependentSliders,
  matchesTrackingPreset,
  normalizeTrackingDeviceSerial,
  resolveEffectiveTrackingValues,
  saveTrackingPreset,
  saveTrackingSlider,
  type TrackingDimensionSpec,
} from '../trackingParams';
import type { SavedTrackingConfig, TelemetryState } from '../types';
import { HBadge, HButton, HSlider } from './ui';

export interface TrackerTuningModalTarget {
  serial: string;
  partLabel?: string;
  badge?: string;
  model?: string;
}

function ModalSliderRow({
  spec,
  targetSerial,
  reported,
  disabled,
  onCommitValue,
}: {
  spec: TrackingDimensionSpec;
  targetSerial: string;
  reported: number;
  disabled: boolean;
  onCommitValue: (key: TrackingDimensionSpec['key'], value: number) => Promise<void>;
}) {
  const [draft, setDraft] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setDraft(null);
  }, [targetSerial]);

  useEffect(() => {
    if (disabled) setDraft(null);
  }, [disabled]);

  const confirmed = clampTrackingPercent(reported);
  const displayValue = disabled ? confirmed : (draft ?? confirmed);

  const commit = async (value: number) => {
    const clamped = clampTrackingPercent(value);
    if (disabled || saving) return;
    setDraft(clamped);
    setSaving(true);
    try {
      await onCommitValue(spec.key, clamped);
    } finally {
      setDraft(null);
      setSaving(false);
    }
  };

  return (
    <div onPointerCancel={() => setDraft(null)}>
      <HSlider
        label={spec.label}
        value={displayValue}
        min={0}
        max={100}
        step={5}
        unit="%"
        disabled={disabled || saving}
        onChange={setDraft}
        onCommit={(v) => void commit(v)}
      />
      <p className="mt-1 text-[10.5px] leading-snug text-zinc-500 dark:text-zinc-400">{spec.description}</p>
    </div>
  );
}

export function TrackerTuningModal({
  target,
  telemetryConnected,
  liveState,
  savedTracking,
  onSavedTrackingChange,
  toast,
  onClose,
}: {
  target: TrackerTuningModalTarget | null;
  telemetryConnected: boolean;
  liveState: TelemetryState | null;
  savedTracking: SavedTrackingConfig | null;
  onSavedTrackingChange: (cfg: SavedTrackingConfig) => void;
  toast: (msg: string, err?: boolean) => void;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const normSerial = normalizeTrackingDeviceSerial(target?.serial);

  const tuningSource = (
    telemetryConnected ? liveState?.settings : savedTracking
  ) as Record<string, unknown> | undefined;

  const supportsSliders = checkSupportsIndependentSliders(
    telemetryConnected,
    liveState?.settings ?? {},
  );
  const canEdit = Boolean(normSerial) && (!telemetryConnected || supportsSliders) && !busy;

  const resolved = useMemo(
    () => resolveEffectiveTrackingValues(tuningSource, normSerial),
    [tuningSource, normSerial],
  );

  const isPureStock = matchesTrackingPreset(
    resolved.values as unknown as Record<string, unknown>,
    TRACKING_PRESETS.pureStock,
  );
  const isBalanced = matchesTrackingPreset(
    resolved.values as unknown as Record<string, unknown>,
    TRACKING_PRESETS.balanced,
  );

  const isExemptByCalib = Boolean(
    normSerial &&
      liveState?.spaceCalib?.enabled &&
      liveState.spaceCalib.continuous &&
      normalizeTrackingDeviceSerial(liveState.spaceCalib.contTrackerSerial) === normSerial,
  );

  const isOutputExempt = supportsSliders && (isExemptByCalib || Boolean(
    liveState?.devices?.some((d) => normalizeTrackingDeviceSerial(d.serial) === normSerial &&
      (d.role === 'controller' || d.role === 'hmd')),
  ));

  const handleSaveSlider = async (key: TrackingDimensionSpec['key'], value: number) => {
    if (!normSerial) return;
    try {
      const updated = await saveTrackingSlider({
        telemetryConnected,
        targetSerial: normSerial,
        key,
        value,
      });
      if (updated) onSavedTrackingChange(updated);
    } catch (e) {
      toast(`写入设备参数失败: ${String(e)}`, true);
    }
  };

  const handleApplyPreset = async (
    preset: (typeof TRACKING_PRESETS)[keyof typeof TRACKING_PRESETS],
  ) => {
    if (!normSerial || !canEdit || isOutputExempt) return;
    setBusy(true);
    try {
      const updated = await saveTrackingPreset({
        telemetryConnected,
        targetSerial: normSerial,
        preset,
      });
      if (updated) onSavedTrackingChange(updated);
    } catch (e) {
      toast(`应用预设失败: ${String(e)}`, true);
    } finally {
      setBusy(false);
    }
  };

  const handleResetToGlobal = async () => {
    if (!normSerial || !canEdit) return;
    setBusy(true);
    try {
      const updated = await clearDeviceTrackingTuning({
        telemetryConnected,
        serial: normSerial,
      });
      if (updated) onSavedTrackingChange(updated);
      toast(`已恢复 ${normSerial} 跟随全局默认`);
    } catch (e) {
      toast(`恢复全局默认失败: ${String(e)}`, true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={target !== null} onClose={onClose} className="relative z-50">
      <DialogBackdrop className="fixed inset-0 z-40 bg-black/50 backdrop-blur-[3px] transition-opacity dark:bg-black/70" />

      <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
        <DialogPanel className="glass-modal flex w-full max-w-md max-h-[90vh] flex-col overflow-hidden rounded-2xl shadow-2xl dark:shadow-[0_24px_64px_rgba(0,0,0,0.85)]">
          <div className="h-[3px] w-full shrink-0 bg-[var(--xjb-accent)]" />

          {/* Header */}
          <div className="shrink-0 space-y-2.5 border-b border-zinc-900/[0.08] px-5 pt-4 pb-3.5 dark:border-white/10">
            <div className="flex items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-2.5">
                <div className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-zinc-900/[0.05] text-zinc-800 ring-1 ring-inset ring-zinc-900/10 dark:bg-white/[0.07] dark:text-zinc-100 dark:ring-white/12">
                  <AdjustmentsHorizontalIcon className="size-4.5" />
                </div>
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <DialogTitle className="text-[14.5px] font-bold tracking-tight text-zinc-900 dark:text-white">
                      独立定位参数
                    </DialogTitle>
                    {target?.partLabel && (
                      <HBadge tone="emerald" className="px-2 py-0.5 text-[11px] font-bold">
                        ({target.partLabel})
                      </HBadge>
                    )}
                  </div>
                  <div className="mt-0.5 flex items-center gap-1.5 truncate font-mono text-[11.5px] text-zinc-500 dark:text-zinc-400">
                    {target?.badge && (
                      <span className="rounded bg-zinc-900/[0.06] px-1.5 py-0.2 text-[10.5px] dark:bg-white/[0.08]">
                        {target.badge}
                      </span>
                    )}
                    <span className="truncate">{normSerial}</span>
                    {target?.model && (
                      <span className="truncate font-sans text-[11px] opacity-80">
                        · {target.model}
                      </span>
                    )}
                  </div>
                </div>
              </div>

              <button
                type="button"
                aria-label="关闭独立定位参数窗口"
                onClick={onClose}
                className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-lg text-zinc-500 transition-colors hover:bg-zinc-900/[0.06] hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-white"
              >
                <XMarkIcon className="size-4" />
              </button>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
              <div className="flex items-center gap-1.5">
                {resolved.isCustom ? (
                  <>
                    <HBadge tone="sky" dot className="px-2 py-0.5 text-[11px] font-semibold">
                      独立参数生效
                    </HBadge>
                    <HButton
                      variant="secondary"
                      size="xs"
                      disabled={!canEdit}
                      onClick={() => void handleResetToGlobal()}
                      title="清除该设备独立参数，恢复跟随全局默认"
                    >
                      <ArrowUturnLeftIcon className="size-3" />
                      恢复全局
                    </HButton>
                  </>
                ) : (
                  <HBadge tone="zinc" className="px-2 py-0.5 text-[11px]">
                    当前跟随全局默认
                  </HBadge>
                )}
              </div>

              <div className="glass-well flex items-center gap-1 rounded-lg p-0.5">
                <button
                  type="button"
                  disabled={!canEdit || isOutputExempt}
                  title={TRACKING_PRESETS.pureStock.title}
                  onClick={() => void handleApplyPreset(TRACKING_PRESETS.pureStock)}
                  className={`cursor-pointer rounded-md border px-2 py-0.5 text-[11px] font-semibold transition-all duration-150 disabled:pointer-events-none disabled:opacity-40 ${
                    isPureStock
                      ? 'xjb-chip-active'
                      : 'border-transparent text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-white'
                  }`}
                >
                  {TRACKING_PRESETS.pureStock.label}
                </button>
                <button
                  type="button"
                  disabled={!canEdit || isOutputExempt}
                  title={TRACKING_PRESETS.balanced.title}
                  onClick={() => void handleApplyPreset(TRACKING_PRESETS.balanced)}
                  className={`cursor-pointer rounded-md border px-2 py-0.5 text-[11px] font-semibold transition-all duration-150 disabled:pointer-events-none disabled:opacity-40 ${
                    isBalanced
                      ? 'xjb-chip-active'
                      : 'border-transparent text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-white'
                  }`}
                >
                  {TRACKING_PRESETS.balanced.label}
                </button>
              </div>
            </div>
          </div>

          {/* Sliders Body */}
          <div className="min-h-0 space-y-3.5 overflow-y-auto px-5 py-4">
            <div className="rounded-xl bg-zinc-900/[0.035] px-3 py-2 text-[11px] leading-relaxed text-zinc-600 dark:bg-white/[0.05] dark:text-zinc-300">
              {isOutputExempt ? '当前设备已豁免前两项，仅可调整追踪异常保护。' : TRACKING_SCOPE_NOTICE}
            </div>
            {telemetryConnected && !supportsSliders && (
              <p className="text-[11px] text-amber-600 dark:text-amber-300">当前驱动版本不支持独立滑条，请更新驱动并重启 SteamVR。</p>
            )}

            {TRACKING_DIMENSIONS.map((spec, idx) => (
              <div
                key={spec.key}
                className="grid grid-cols-[24px_minmax(0,1fr)] items-start gap-2.5"
              >
                <span
                  aria-hidden="true"
                  className="pt-0.5 text-right font-mono text-[11px] tabular-nums text-zinc-400/80 select-none dark:text-zinc-500"
                >
                  {String(idx + 1).padStart(2, '0')}
                </span>
                <ModalSliderRow
                  spec={spec}
                  targetSerial={normSerial}
                  reported={(isOutputExempt ? exemptTrackingValue(spec.key) : undefined) ?? resolved.values[spec.key]}
                  disabled={!canEdit || (isOutputExempt && exemptTrackingValue(spec.key) !== undefined)}
                  onCommitValue={handleSaveSlider}
                />
              </div>
            ))}
          </div>

          {/* Footer */}
          <div className="flex shrink-0 items-center justify-between gap-3 border-t border-zinc-900/[0.08] px-5 py-3 dark:border-white/10">
            <span className="text-[11px] text-zinc-500 dark:text-zinc-400">
              拖动任一滑块即刻为该设备保存独立配置
            </span>
            <HButton variant="secondary" size="sm" onClick={onClose}>
              完成
            </HButton>
          </div>
        </DialogPanel>
      </div>
    </Dialog>
  );
}
