import { useCallback, useEffect, useState } from 'react';

const BASE_NAMES_STORAGE_KEY = 'xjb-base-names-v1';
const BASE_NAMES_EVENT = 'xjb-base-names-change';
const MAX_BASE_NAME_LEN = 18;

export function loadBaseNames(): Record<string, string> {
  try {
    const raw = window.localStorage.getItem(BASE_NAMES_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string' && v.trim()) {
        out[k] = v.trim().slice(0, MAX_BASE_NAME_LEN);
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function saveBaseName(serial: string, nickname: string): Record<string, string> {
  const key = serial.trim();
  if (!key) return loadBaseNames();
  const next = loadBaseNames();
  const cleaned = nickname.trim().slice(0, MAX_BASE_NAME_LEN);
  if (cleaned) {
    next[key] = cleaned;
  } else {
    delete next[key];
  }
  try {
    window.localStorage.setItem(BASE_NAMES_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // ignore storage quota errors
  }
  try {
    window.dispatchEvent(new CustomEvent<Record<string, string>>(BASE_NAMES_EVENT, { detail: next }));
  } catch {
    // ignore
  }
  return next;
}

export function useBaseNames(): [
  Record<string, string>,
  (serial: string, nickname: string) => void,
] {
  const [names, setNames] = useState<Record<string, string>>(() => loadBaseNames());

  useEffect(() => {
    const onCustom = (e: Event) => {
      const detail = (e as CustomEvent<Record<string, string>>).detail;
      if (detail && typeof detail === 'object') {
        setNames(detail);
      } else {
        setNames(loadBaseNames());
      }
    };
    const onStorage = (e: StorageEvent) => {
      if (e.key === BASE_NAMES_STORAGE_KEY) {
        setNames(loadBaseNames());
      }
    };
    window.addEventListener(BASE_NAMES_EVENT, onCustom);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(BASE_NAMES_EVENT, onCustom);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  const setBaseName = useCallback((serial: string, nickname: string) => {
    const next = saveBaseName(serial, nickname);
    setNames(next);
  }, []);

  return [names, setBaseName];
}
