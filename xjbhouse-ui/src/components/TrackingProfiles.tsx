import React, { useState, useRef } from 'react';
import { msg, tr } from '../i18n';
import { HButton } from './ui';
import { ToolDialog } from './TrackingTools';
import {
  PROFILE_KEY,
  MAX_PROFILE_BYTES,
  encodeProfiles,
  decodeProfiles,
  mergeProfiles,
  type TrackingProfile,
} from '../lib/trackingProfiles';
import type { DeviceTuningEntry } from '../types';

type Props = {
  target: string;
  values: DeviceTuningEntry;
  disabled: boolean;
  apply: (values: DeviceTuningEntry) => Promise<boolean>;
  toast: (text: string, error?: boolean) => void;
};
function readSaved() {
  const raw = localStorage.getItem(PROFILE_KEY);
  return raw ? decodeProfiles(raw) : [];
}

export function TrackingProfiles({ target, values, disabled, apply, toast }: Props) {
  const [profiles, setProfiles] = useState<TrackingProfile[]>([]);
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [deleting, setDeleting] = useState('');
  const file = useRef<HTMLInputElement>(null);
  const lock = useRef(false);
  const targetName = target === 'global' ? tr('全局默认') : target;
  function save(next: TrackingProfile[]) {
    localStorage.setItem(PROFILE_KEY, encodeProfiles(next));
    setProfiles(next);
    setDeleting('');
  }
  function create() {
    try {
      const label = name.trim();
      if (profiles.some((p) => p.name.toLowerCase() === label.toLowerCase())) {
        toast(tr('方案名称已存在'), true);
        return;
      }
      save(mergeProfiles(profiles, [{ name: label, values }]));
      setName('');
      toast(tr('方案已保存'));
    } catch {
      toast(tr('保存失败，请检查名称、存储空间和方案数量'), true);
    }
  }
  async function importFile(source: File) {
    try {
      if (source.size > MAX_PROFILE_BYTES) throw new Error();
      const incoming = decodeProfiles(await source.text());
      if (!incoming.length) throw new Error();
      const current = readSaved();
      const next = mergeProfiles(current, incoming);
      save(next);
      toast(msg('已导入 {0} 个方案', next.length - current.length));
    } catch {
      toast(tr('导入失败，请检查方案文件。最多 48 个方案，文件上限 64 KB。'), true);
    }
  }
  function exportFile() {
    const url = URL.createObjectURL(new Blob([encodeProfiles(profiles)], { type: 'application/json' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'XJBHouse-tracking.json';
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }
  async function activate(p: TrackingProfile) {
    if (disabled || lock.current) return;
    lock.current = true;
    try {
      if (await apply(p.values)) {
        setOpen(false);
        toast(msg('已应用 {0} · {1}', p.name, targetName));
      }
    } finally {
      lock.current = false;
    }
  }
  const summary = (v: DeviceTuningEntry) =>
    [v.overshootLevel, v.antiJitterLevel, v.antiFlyLevel].map((x) => x + '%').join(' / ');
  return (
    <>
      <HButton
        variant="secondary"
        size="xs"
        onClick={() => {
          try {
            setProfiles(readSaved());
            setName('');
            setDeleting('');
            setOpen(true);
          } catch {
            toast(tr('无法读取本地方案'), true);
          }
        }}
      >
        {tr('参数方案')}
      </HButton>
      {open && (
        <ToolDialog title="追踪参数方案" close={() => setOpen(false)}>
          <div className="glass-well space-y-1.5 rounded-xl p-3">
            <div className="flex flex-wrap items-center justify-between gap-2 font-semibold">
              <span>{targetName}</span>
              <span className="font-mono text-xs">{summary(values)}</span>
            </div>
            <div className="text-xs text-zinc-500 dark:text-zinc-400">
              {tr('过冲抑制 / 位姿平滑 / 追踪异常保护')}
            </div>
            <p className="text-xs">{tr('仅应用到当前选择的目标。切换全局方案会保留设备独立设置。')}</p>
          </div>
          <form
            className="flex gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (!disabled && name.trim()) create();
            }}
          >
            <input
              maxLength={36}
              value={name}
              onChange={(e) => setName(e.target.value)}
              aria-label={tr('方案名称')}
              placeholder={tr('方案名称，如舞蹈、日常 VR、动捕')}
              className="glass-well min-w-0 flex-1 rounded-lg border border-zinc-400/30 px-3 py-2"
            />
            <HButton
              variant="primary"
              disabled={disabled || !name.trim()}
              onClick={(e) => {
                e.preventDefault();
                create();
              }}
            >
              {tr('保存当前参数')}
            </HButton>
          </form>
          {profiles.map((p) => (
            <div key={p.name} className="flex flex-wrap items-center gap-2 border-b border-zinc-500/15 pb-2">
              <div className="min-w-0 flex-1">
                <div className="truncate font-semibold">{p.name}</div>
                <div className="font-mono text-xs text-zinc-500 dark:text-zinc-400">{summary(p.values)}</div>
              </div>
              <HButton size="sm" disabled={disabled} onClick={() => void activate(p)}>
                {tr('应用')}
              </HButton>
              <HButton
                size="sm"
                variant={deleting === p.name ? 'danger' : 'secondary'}
                onClick={() => {
                  if (deleting !== p.name) return setDeleting(p.name);
                  try {
                    save(profiles.filter((row) => row !== p));
                  } catch {
                    toast(tr('无法保存方案'), true);
                  }
                }}
              >
                {tr(deleting === p.name ? '确认删除' : '删除')}
              </HButton>
            </div>
          ))}
          <div className="flex flex-wrap items-center gap-2">
            <input
              className="hidden"
              type="file"
              accept=".json,application/json"
              ref={file}
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = '';
                if (f) void importFile(f);
              }}
            />
            <HButton size="sm" variant="secondary" onClick={() => file.current?.click()}>
              {tr('导入方案')}
            </HButton>
            <HButton size="sm" variant="secondary" disabled={!profiles.length} onClick={exportFile}>
              {tr('导出全部')}
            </HButton>
            <HButton size="sm" className="ml-auto" onClick={() => setOpen(false)}>
              {tr('关闭')}
            </HButton>
          </div>
        </ToolDialog>
      )}
    </>
  );
}
