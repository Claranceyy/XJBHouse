export type UiLocale = 'zh' | 'en' | 'ja' | 'ko';
export const LOCALE_KEY = 'xjb-locale';
export const validLocale = (s: unknown): s is UiLocale =>
  s === 'zh' || s === 'en' || s === 'ja' || s === 'ko';

export function deviceLocale(languages: readonly (string | null | undefined)[]): UiLocale {
  for (const tag of languages) {
    const language = tag?.trim().split(/[-_]/, 1)[0].toLowerCase();
    if (validLocale(language)) return language;
  }
  return 'en';
}

export async function startupLocale(
  saved: unknown,
  guide: string | null,
  detect: () => Promise<UiLocale>,
): Promise<UiLocale> {
  if (validLocale(saved)) return saved;
  // Older builds did not save the default Chinese setting. Keep it on upgrade.
  if (guide === 'completed' || guide === 'dismissed') return 'zh';
  return detect();
}

// The source is the Simplified Chinese UI copy. Entries are [English, Japanese, Korean].
export type Catalog = Record<string, readonly string[]>;
const column = { en: 0, ja: 1, ko: 2 };
const slot = /\{(\d+)\}/g;

export function interpolate(pattern: string, values: readonly unknown[]): string {
  return pattern.replace(slot, (key, index) => Number(index) < values.length ? String(values[index]) : key);
}

// A few producers, including the native bridge, return already-formatted messages.
// Only match complete known templates. Never do a substring rewrite of arbitrary input.
function makeTemplate(source: string, value: string) {
  const parts = source.split(/\{\d+\}/);
  const anchor = parts.reduce((a, b) => a.length > b.length ? a : b);
  const fixedLength = parts.reduce((n, part) => n + part.length, 0);
  return { parts, anchor, value, fixedLength };
}

function capture(text: string, parts: string[]) {
  if (!text.startsWith(parts[0]) || !text.endsWith(parts[parts.length - 1])) return;
  const args: string[] = [];
  let cursor = parts[0].length;
  for (let i = 1; i < parts.length; i++) {
    const end = i === parts.length - 1 ? text.length - parts[i].length : text.indexOf(parts[i], cursor);
    if (end < cursor) return;
    args.push(text.slice(cursor, end));
    cursor = end + parts[i].length;
  }
  return args;
}

export function createTranslator(locale: UiLocale, catalogs: Catalog[]) {
  if (locale === 'zh') return (text: string) => text;
  const messages = new Map<string, string>();
  for (const catalog of catalogs) {
    for (const [source, translations] of Object.entries(catalog)) {
      const translated = translations[column[locale]];
      if (translated) messages.set(source, translated);
    }
  }
  const templates = Array.from(messages)
    .filter(([source]) => source.includes('{0}'))
    .map(([key, value]) => makeTemplate(key, value))
    // A full warning with a process list takes priority over a generic suffix.
    .sort((a, b) => b.fixedLength - a.fixedLength || b.anchor.length - a.anchor.length);
  const cache = new Map<string, string>();

  function translate(text: string, depth = 0): string {
    if (!text || !/[\u3400-\u9fff]/.test(text)) return text;
    const direct = messages.get(text) ?? cache.get(text);
    if (direct !== undefined) return direct;
    if (depth >= 4 || text.length > 4096) return text;
    for (const { parts, anchor, value } of templates) {
      if (!text.includes(anchor)) continue;
      const values = capture(text, parts);
      if (values) return interpolate(value, values.map(v => translate(v, depth + 1)));
    }
    const plain = text.trim();
    if (plain !== text) return text.replace(plain, () => translate(plain, depth + 1));
    // Structured status lines, e.g. a name, battery and connection state.
    if (/[\n·]/.test(text)) {
      return text.split(/([·\n])/).map(part => part === '·' || part === '\n' ? part : translate(part, depth + 1)).join('');
    }
    return text;
  }
  return (text: string) => {
    const result = translate(text);
    if (text.length < 256 && !messages.has(text) && !cache.has(text) && /[\u3400-\u9fff]/.test(text)) {
      if (cache.size >= 512) cache.clear();
      cache.set(text, result);
    }
    return result;
  };
}
