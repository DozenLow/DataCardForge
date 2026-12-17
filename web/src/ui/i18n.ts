/**
 * Minimal i18n layer.
 *
 * The Qt frontend externalised every string into `.ts` files. Without a build-time
 * extraction step in the web stack, the pragmatic equivalent is a typed dictionary
 * plus a `t()` helper — same "no literals in components" discipline, far less
 * scaffolding. Adding a locale means adding one object.
 */

import { dictionaries, type Locale, type MessageKey } from '../i18n/messages.ts';

export type { Locale, MessageKey } from '../i18n/messages.ts';


type TranslateFn = (key: MessageKey, params?: Record<string, string | number>) => string;

/** Build a `t()` bound to one locale. Unknown keys fall back to the key itself. */
export function createTranslator(locale: Locale): TranslateFn {
  const dict: Record<string, string> = dictionaries[locale];
  return (key, params) => {
    let text = dict[key] ?? key;
    if (params) {
      for (const [name, value] of Object.entries(params)) {
        text = text.split(`{${name}}`).join(String(value));
      }
    }
    return text;
  };
}

/**
 * One translator instance per locale.
 *
 * Components hand `t` to `useMemo`/`useCallback` dependency arrays, so returning a fresh
 * closure on every render invalidated every memo that mentioned it — which made each
 * chart rebuild its whole ECharts option (and re-apply it with `notMerge`) whenever any
 * card moved. Caching by locale keeps the identity stable for the life of the locale.
 */
const translators = new Map<Locale, TranslateFn>();

export function translatorFor(locale: Locale): TranslateFn {
  let cached = translators.get(locale);
  if (!cached) {
    cached = createTranslator(locale);
    translators.set(locale, cached);
  }
  return cached;
}

/** Pick a sensible default locale from the browser, defaulting to Chinese. */
export function detectLocale(): Locale {
  if (typeof navigator === 'undefined') return 'zh';
  return navigator.language.toLowerCase().startsWith('zh') ? 'zh' : 'en';
}

/** Human-readable byte size, used by the export status message. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}
