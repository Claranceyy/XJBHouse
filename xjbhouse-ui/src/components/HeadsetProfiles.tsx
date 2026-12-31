import { useRef, useState } from 'react';
import { ChevronDownIcon, ChevronRightIcon, PlusIcon } from '@heroicons/react/20/solid';
import { sendTelemetryCmd } from '../backend';
import { msg, tr } from '../i18n';
import { canManageHeadset, profileCommand, profileNameTooLong, type ProfileChange } from '../lib/headsetProfiles';
import { getHeadsetProfile, type HeadsetProfile, type TelemetryState } from '../types';
import { ToolDialog } from './TrackingTools';
import { HButton, HSwitch } from './ui';

interface Props {
  live?: TelemetryState | null;
  compact?: boolean;
  inline?: boolean;
  vr?: boolean;
  toast?: (text: string, error?: boolean) => void;
}

export function HeadsetProfiles(props: Props) {
  const profile = getHeadsetProfile(props.live);
  if (!profile) return null;
  // Changing headsets must dismiss an open editor, including any uncommitted name.
  return <ProfileControl key={profile.token + ':' + profile.id + ':' + profile.connected} {...props} profile={profile} />;
}

function ProfileControl({ live, profile, compact, inline, vr, toast }: Props & { profile: HeadsetProfile }) {
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  const title = !profile.connected
    ? '等待头显'
    : !profile.id && canManageHeadset(profile) ? '选择头显档案' : '头显档案';
  const panel = (
    <ProfilePanel
      profile={profile}
      close={inline ? undefined : close}
      toast={toast}
      staticSaved={live?.spaceCalib?.staticSaved}
      continuousSaved={live?.spaceCalib?.continuousSaved}
    />
  );
  if (inline) {
    return (
      <section className="glass-card space-y-3 rounded-2xl p-4 text-sm text-zinc-900 dark:text-zinc-100">
        <h3 className="text-base font-bold">{tr(title)}</h3>
        {panel}
      </section>
    );
  }
  return (
    <>
      <HButton
        size={vr ? 'md' : 'sm'}
        variant={profile.id ? 'secondary' : 'amber'}
        disabled={!profile.connected}
        title={tr(title) + (profile.name ? ' · ' + profile.name : '')}
        className="min-w-0 max-w-full"
        onClick={() => setOpen(true)}
      >
        {profile.connected && profile.id ? (
          <>
            <span className={compact ? 'max-w-20 truncate' : 'max-w-36 truncate'}>{profile.name}</span>
            <span className="font-mono font-semibold text-[var(--xjb-accent)]">{profile.id}</span>
          </>
        ) : <span>{tr(title)}</span>}
        {profile.connected && <ChevronDownIcon className="size-4 shrink-0" />}
      </HButton>
      {open && <ToolDialog title={title} close={close}>{panel}</ToolDialog>}
    </>
  );
}

function ProfilePanel({
  profile, close, toast, staticSaved, continuousSaved,
}: {
  profile: HeadsetProfile;
  close?: () => void;
  toast?: Props['toast'];
  staticSaved?: boolean;
  continuousSaved?: boolean;
}) {
  const choices = profile.choices ?? [];
  const others = choices.filter(choice => choice.id !== profile.id);
  const [creating, setCreating] = useState(!profile.id && !choices.length);
  const [name, setName] = useState(profile.name);
  const [newName, setNewName] = useState(() => msg('头显 {0}', choices.length + 1));
  const [automatic, setAutomatic] = useState(profile.automatic);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef(false);
  const draft = (creating ? newName : name).trim();
  const nameTooLong = profileNameTooLong(draft);
  const ready = canManageHeadset(profile);
  const edited = draft !== profile.name || automatic !== profile.automatic;

  async function commit(change: ProfileChange) {
    if (!ready || pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      await sendTelemetryCmd(profileCommand(profile, change), true);
      close?.();
      toast?.(tr(change.action === 'edit' ? '已保存头显档案' : '已切换头显档案'));
    } catch (e) {
      setError(String(e));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  if (!ready) {
    return <p role="status">{tr(profile.error || (profile.connected
      ? '正在识别头显…'
      : '连接头显后即可使用独立档案。'))}</p>;
  }

  return (
    <>
      <p className="text-xs leading-relaxed text-zinc-600 dark:text-zinc-300">
        {tr('每台头显分别保存单次校准、连续校准和各房间的基站布局。')}
      </p>
      {!creating && profile.id && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
          <span className="font-mono font-bold text-[var(--xjb-accent)]">{profile.id}</span>
          {staticSaved !== undefined && continuousSaved !== undefined && (
            <>
              <span>{tr('当前房间')}</span>
              <span>{tr('单次校准')} · {tr(staticSaved ? '有记录' : '无记录')}</span>
              <span>{tr('连续校准')} · {tr(continuousSaved ? '有记录' : '无记录')}</span>
            </>
          )}
        </div>
      )}
      {!creating && others.length > 0 && (
        <div className="space-y-2">
          <p className="text-xs text-zinc-600 dark:text-zinc-300">
            {tr(profile.id ? '切换到另一台头显' : '无法自动区分头显，请选择本次使用的档案。')}
          </p>
          <div className="max-h-48 space-y-2 overflow-y-auto">
            {others.map(choice => (
              <HButton key={choice.id} className="w-full" disabled={busy}
                onClick={() => void commit({ action: 'choose', profileId: choice.id })}>
                <span className="min-w-0 flex-1 truncate text-left">{choice.name}</span>
                <span className="font-mono">{choice.id}</span>
                <ChevronRightIcon className="size-4 shrink-0" />
              </HButton>
            ))}
          </div>
        </div>
      )}
      {creating && (
        <p className="text-xs leading-relaxed text-amber-700 dark:text-amber-300">
          {tr(choices.length
            ? '仅在多台头显共用同一串流身份时新建。下次连接时需要手动选档。'
            : '未获取到唯一序列号，请为这台头显命名。下次连接时需要手动选档。')}
        </p>
      )}
      {(creating || profile.id) && (
        <label className="block space-y-1.5 text-xs font-medium">
          <span>{tr('头显名称')}</span>
          <input
            className="block w-full rounded-lg border border-zinc-500/30 bg-transparent px-3 py-2 text-sm focus:outline-[var(--xjb-accent)]"
            placeholder={tr('头显名称')}
            value={creating ? newName : name}
            onChange={e => (creating ? setNewName : setName)(e.currentTarget.value)}
            disabled={busy}
            maxLength={120}
          />
          {nameTooLong && <span className="text-rose-500">{tr('名称过长，请缩短后再试。')}</span>}
        </label>
      )}
      {!creating && profile.id && (
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-3 font-medium">
            <span>{tr('自动备份并重学当前房间')}</span>
            <HSwitch ariaLabel="自动备份并重学当前房间" checked={automatic} disabled={busy} onChange={setAutomatic} />
          </div>
          <p className="text-xs leading-relaxed text-zinc-600 dark:text-zinc-300">
            {tr('仅对这台头显生效。至少有三座基站且检测到多座移位时，默认只提醒。开启后会先备份再重学，追踪将短暂中断。')}
          </p>
        </div>
      )}
      {(error || profile.error) && <p role="alert" className="break-words text-rose-500">{tr(error || profile.error)}</p>}
      <div className="flex flex-wrap items-center justify-end gap-2">
        {!creating && (
          <HButton variant={profile.id ? 'ghost' : 'primary'} className="mr-auto" disabled={busy}
            onClick={() => { setCreating(true); setError(''); }}>
            <PlusIcon className="size-4" /><span>{tr('新建头显档案')}</span>
          </HButton>
        )}
        {creating && choices.length > 0 ? (
          <HButton disabled={busy} onClick={() => { setCreating(false); setError(''); }}>{tr('取消')}</HButton>
        ) : close && <HButton disabled={busy} onClick={close}>{tr('关闭')}</HButton>}
        {(creating || profile.id) && (
          <HButton variant="primary" disabled={busy || !draft || nameTooLong || (!creating && !edited)}
            onClick={() => void commit(creating
              ? { action: 'create', name: draft }
              : { action: 'edit', name: draft, automatic })}>
            {tr(creating ? '创建并使用' : '保存')}
          </HButton>
        )}
      </div>
    </>
  );
}
