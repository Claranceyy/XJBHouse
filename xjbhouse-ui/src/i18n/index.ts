import { useSyncExternalStore } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { loadSharedBodyMap, saveSharedLocale } from '../bodyMap';
import { guidePreference } from '../lib/onboarding';
import { hasTauri } from '../runtime';
import {
  createTranslator, deviceLocale, interpolate, LOCALE_KEY, startupLocale, validLocale, type UiLocale,
} from './translate';
export type { UiLocale } from './translate';

let locale: UiLocale = 'zh';
let translate = createTranslator('zh', []);
const listeners = new Set<() => void>();
const subscribe = (callback: () => void) => {
  listeners.add(callback);
  return () => { listeners.delete(callback); };
};
export const currentLocale = () => locale;
export const useLocale = () => useSyncExternalStore(subscribe, currentLocale);

// Keep original labels available for state, comparisons, device commands and logging.
// Only translate strings at presentation boundaries.
export function tr<T>(value: T): T extends string ? string : T;
export function tr(value: unknown) {
  return typeof value === 'string' ? translate(value) : value;
}
export function msg(key: string, ...values: unknown[]) {
  return interpolate(translate(key), values);
}

// Process names and hardware IDs stay verbatim. Only the separator varies.
export function joinNames(names: readonly string[]) {
  return names.join(locale === 'zh' || locale === 'ja' ? '、' : ', ');
}

const loadCatalogs = async () => {
  const modules = await Promise.all([
    import('./bridge.json'), import('./native.json'), import('./diag.json'), import('./setup.json'),
    import('./tracking.json'), import('./core.json'),
    import('./headsets.json'), import('./layoutAlerts.json'),
  ]);
  return modules.map(m => m.default);
};
let catalogs: ReturnType<typeof loadCatalogs> | undefined;
let request = 0;
async function activate(next: UiLocale) {
  const id = ++request;
  const data = next === 'zh' ? [] : await (catalogs ??= loadCatalogs().catch(error => {
    catalogs = undefined;
    throw error;
  }));
  if (request !== id) return false;
  document.documentElement.lang = next === 'zh' ? 'zh-CN' : next;
  if (next !== locale) {
    translate = createTranslator(next, data);
    locale = next;
    listeners.forEach(listener => listener());
  }
  return true;
}

function readPreference() {
  try {
    const stored = localStorage.getItem(LOCALE_KEY);
    if (validLocale(stored)) return stored;
  } catch { /* Storage can be unavailable in a restricted WebView. */ }
}

function rememberLocale(next: UiLocale) {
  try { localStorage.setItem(LOCALE_KEY, next); } catch { /* Keep this session usable. */ }
}

export async function chooseLocale(next: UiLocale) {
  if (!validLocale(next) || !(await activate(next))) return;
  rememberLocale(next);
  if (hasTauri()) await saveSharedLocale(next);
}

async function detectDeviceLocale() {
  const system = hasTauri()
    ? await invoke<string | null>('xjb_system_ui_language').catch(() => null)
    : null;
  return deviceLocale([system, ...(navigator.languages ?? []), navigator.language]);
}

// Native startup discovers the window role after React mounts. Only the desktop
// should publish a new default, even if the VR WebView is the first to start.
let pendingDefault: UiLocale | undefined;

export async function initLocale() {
  window.addEventListener('storage', event => {
    if (event.key === LOCALE_KEY) {
      void activate(validLocale(event.newValue) ? event.newValue : 'zh').catch(console.error);
    }
  });
  const version = request;
  const stored = readPreference();
  const shared = !stored && hasTauri()
    ? (await loadSharedBodyMap().catch(() => null))?.locale
    : undefined;
  const next = await startupLocale(stored ?? shared, guidePreference(), detectDeviceLocale);
  if (version !== request || !(await activate(next)) || stored) return;
  if (hasTauri()) pendingDefault = next;
  else rememberLocale(next);
}

// Desktop and the native VR overlay have separate WebView profiles. Reuse the
// existing shared HUD settings read instead of creating another polling loop.
export function syncOverlayLocale(value: unknown) {
  if (hasTauri() && validLocale(value) && value !== locale) {
    void activate(value).catch(console.error);
  }
}
export async function syncDesktopLocale() {
  if (!hasTauri()) return;
  const version = request;
  const shared = (await loadSharedBodyMap())?.locale;
  if (version !== request) return;
  const stored = readPreference();
  if (stored) {
    if (stored !== shared) await saveSharedLocale(stored);
  } else if (validLocale(shared)) {
    if (shared === locale || await activate(shared)) rememberLocale(shared);
  } else if (pendingDefault && pendingDefault === locale) {
    rememberLocale(pendingDefault);
    await saveSharedLocale(pendingDefault);
  }
  pendingDefault = undefined;
}
