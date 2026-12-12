import { hasTauri } from './runtime';
import { invoke } from '@tauri-apps/api/core';
import type { SharedBodyMapEntry, SharedBodyMapPayload, SharedTarkovHudSkin } from './types';

const storageKey = 'xjb-tarkov-body-map-shared-v1';
type Slots = SharedBodyMapPayload['slots'];
type Changes = Record<string, SharedBodyMapEntry | null>;

function readPreview(): SharedBodyMapPayload | null {
  const raw = localStorage.getItem(storageKey);
  if (raw === null) return null;
  const parsed = JSON.parse(raw);
  if (!parsed || !parsed.slots || typeof parsed.slots !== 'object' || Array.isArray(parsed.slots)) {
    throw new Error('身体映射文件格式无效');
  }
  return parsed;
}

export function loadSharedBodyMap(): Promise<SharedBodyMapPayload | null> {
  return hasTauri() ? invoke('xjb_load_body_map') : Promise.resolve().then(readPreview);
}

type BodyMapPatch = Pick<SharedBodyMapPayload, 'skin' | 'locale'> & { slots?: Changes };

async function patchMap(payload: BodyMapPatch, expectedSlots: Record<string, string | null>) {
  if (hasTauri()) {
    await invoke('xjb_save_body_map', { payload, expectedSlots });
    return;
  }
  const update = () => {
    const map = readPreview() ?? { version: 1, slots: {} } as SharedBodyMapPayload;
    for (const [key, value] of Object.entries(payload.slots ?? {})) {
      const current = map.slots[key]?.itemKey ?? null;
      if (current !== expectedSlots[key] && current !== (value?.itemKey ?? null)) {
        throw new Error('此部位已在另一个窗口修改，请重新打开设备页核对绑定');
      }
      if (value) map.slots[key] = value;
      else delete map.slots[key];
    }
    for (const [key, value] of Object.entries(payload.slots ?? {})) {
      if (value && Object.entries(map.slots).some(([other, entry]) => other !== key && entry.itemKey === value.itemKey)) {
        throw new Error('此设备已在另一个窗口绑定到其它部位，请重新打开设备页核对');
      }
    }
    if (payload.skin) map.skin = payload.skin;
    if (payload.locale) map.locale = payload.locale;
    localStorage.setItem(storageKey, JSON.stringify(map));
  };
  if (navigator.locks) await navigator.locks.request(storageKey, update);
  else update();
}

export async function loadSharedHudSkin(): Promise<SharedTarkovHudSkin | null> {
  const skin = (await loadSharedBodyMap())?.skin;
  return skin === 'cat' || skin === 'girl' || skin === 'tarkov' ? skin : null;
}

let localeWrite = Promise.resolve();
export function saveSharedLocale(locale: NonNullable<SharedBodyMapPayload['locale']>): Promise<void> {
  localeWrite = localeWrite.catch(() => {}).then(() => patchMap({ locale }, {}));
  return localeWrite;
}

let skinWrite = Promise.resolve();
export function saveSharedHudSkin(skin: SharedTarkovHudSkin): Promise<void> {
  skinWrite = skinWrite.catch(() => {}).then(() => patchMap({ skin }, {}));
  return skinWrite;
}

function sameBinding(a?: SharedBodyMapEntry, b?: SharedBodyMapEntry): boolean {
  return a === b || Boolean(a && b && a.itemKey === b.itemKey && a.serial === b.serial &&
    a.dongleSerial === b.dongleSerial && a.slot === b.slot && a.badge === b.badge);
}

export class BodyBindingsWriter {
  confirmed: Slots;
  private requested: string;
  private pending = Promise.resolve();

  constructor(initial: Slots) {
    this.confirmed = initial;
    this.requested = JSON.stringify(initial);
  }

  submit(slots: Slots, retry = false): Promise<void> {
    const key = JSON.stringify(slots);
    if (key === this.requested && !retry) return this.pending;
    this.requested = key;
    this.pending = this.pending.catch(() => {}).then(async () => {
      const changes: Changes = {};
      const expected: Record<string, string | null> = {};
      for (const id of new Set([...Object.keys(this.confirmed), ...Object.keys(slots)])) {
        const before = this.confirmed[id];
        const after = slots[id];
        if (sameBinding(before, after)) continue;
        changes[id] = after ?? null;
        expected[id] = before?.itemKey ?? null;
      }
      if (Object.keys(changes).length) await patchMap({ slots: changes }, expected);
      this.confirmed = slots;
    });
    return this.pending;
  }
}
