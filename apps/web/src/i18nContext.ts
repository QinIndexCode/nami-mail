import { createContext } from "react";

export type LocaleMetadata = {
  locale: string;
  nativeName: string;
};

export type TranslationValues = Record<string, string | number | null | undefined>;
export type Translate = (key: string, values?: TranslationValues) => string;

export type I18nContextValue = {
  locale: string;
  locales: readonly LocaleMetadata[];
  setLocale: (locale: string) => void;
  t: Translate;
  formatDate: (value: Date | number | string, options?: Intl.DateTimeFormatOptions) => string;
  formatRelativeTime: (value: number, unit: Intl.RelativeTimeFormatUnit, options?: Intl.RelativeTimeFormatOptions) => string;
};

// Keep the context independent of the locale catalog. During a hot update,
// a refreshed consumer must still see the provider that mounted before it.
export const I18nContext = createContext<I18nContextValue | null>(null);
