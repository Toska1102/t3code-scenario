import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts";
import { readGTLocale, formatGTMessage } from "../../../web/src/i18n/clientCatalog";
import {
  readBrowserLanguageSettings,
  subscribeBrowserClientSettingsWrites,
  writeBrowserClientLanguage,
} from "../../../web/src/browserClientLanguage";
import {
  DEFAULT_LOCALE,
  SUPPORTED_LOCALES,
  resolveWebLocaleSelection,
} from "../../../web/src/i18n/locales";

import translations from "./translations.json";

export { DEFAULT_LOCALE, SUPPORTED_LOCALES };

const catalogs: Readonly<Record<string, Readonly<Record<string, string>>>> = translations;
export type Translate = (
  chinese: string,
  english: string,
  values?: Readonly<Record<string, string | number>>,
) => string;

export function translator(
  locale: string,
  upstream?: Readonly<Record<string, unknown>>,
): Translate {
  return (chinese, english, values) =>
    formatGTMessage(
      english,
      locale,
      values,
      upstream,
      locale === "zh" ? chinese : catalogs[locale]?.[english],
    );
}

export async function loadTranslator(locale: string): Promise<Translate> {
  const upstream =
    locale === "zh" || locale === DEFAULT_LOCALE
      ? undefined
      : await readGTLocale(locale).catch(() => undefined);
  return translator(locale, upstream);
}

export async function readLanguage(): Promise<string> {
  const bridge = window.desktopBridge;
  const settings = bridge ? await bridge.getClientSettings() : readBrowserLanguageSettings();
  return settings?.language ?? DEFAULT_CLIENT_SETTINGS.language;
}

export async function saveLanguage(language: string): Promise<void> {
  const bridge = window.desktopBridge;
  if (bridge) {
    const current = await bridge.getClientSettings();
    await bridge.setClientSettings({ ...(current ?? DEFAULT_CLIENT_SETTINGS), language });
  } else {
    writeBrowserClientLanguage(language);
  }
}

export function resolveLanguage(language: string) {
  return resolveWebLocaleSelection(language, navigator.languages).catalogLocale;
}

export function subscribeLanguage(onChange: () => void): () => void {
  const unsubscribe = window.desktopBridge
    ? undefined
    : subscribeBrowserClientSettingsWrites(onChange);
  window.addEventListener("languagechange", onChange);
  return () => {
    unsubscribe?.();
    window.removeEventListener("languagechange", onChange);
  };
}
