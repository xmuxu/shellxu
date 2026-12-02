import { english } from './uiEnglish';

export const uiLanguageOptions = ['system', 'zh-CN', 'en'] as const;
export type UiLanguage = (typeof uiLanguageOptions)[number];
export type UiLocale = Exclude<UiLanguage, 'system'>;

let locale: UiLocale = 'zh-CN';

export function resolveUiLocale(preference: UiLanguage, systemLanguage: string): UiLocale {
  if (preference !== 'system') return preference;
  return /^zh(?:[-_]|$)/i.test(systemLanguage) ? 'zh-CN' : 'en';
}

export function setUiLocale(value: UiLocale) {
  locale = value;
}

export function getUiLocale() {
  return locale;
}

export function t(source: string, ...values: unknown[]) {
  const template = locale === 'en' && Object.hasOwn(english, source) ? english[source] : source;
  return values.length
    ? template.replace(/\{(\d+)\}/g, (match, index: string) =>
        +index < values.length ? String(values[+index]) : match,
      )
    : template;
}
