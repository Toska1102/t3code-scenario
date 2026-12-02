import { formatGTMessage, readGTLocale } from "../../../web/src/i18n/clientCatalog";
import {
  DEFAULT_LOCALE,
  nativeLanguageName,
  resolveWebLocaleSelection,
  SUPPORTED_LOCALES,
  SYSTEM_LANGUAGE,
} from "../../../web/src/i18n/locales";

import translations from "./hostedTranslations.json";
import type { WorkbenchLanguages } from "./runtime";

export const hostedCatalogs: Readonly<
  Record<string, Readonly<Record<string, string | undefined>>>
> = translations;

const localeOptions = SUPPORTED_LOCALES.map((locale) => ({
  value: locale,
  label: nativeLanguageName(locale),
  lang: locale,
}));

export const hostedLanguages: WorkbenchLanguages = {
  options: (t) => [
    { value: SYSTEM_LANGUAGE, label: t("系统默认", "System default") },
    ...localeOptions,
  ],
  async load(preference) {
    const { catalogLocale: locale } = resolveWebLocaleSelection(preference, navigator.languages);
    const upstream =
      locale === "zh" || locale === DEFAULT_LOCALE
        ? undefined
        : await readGTLocale(locale).catch(() => undefined);
    return {
      language: locale === preference ? locale : SYSTEM_LANGUAGE,
      locale,
      t: (chinese, english, values) =>
        formatGTMessage(
          english,
          locale,
          values,
          upstream,
          locale === "zh" ? chinese : hostedCatalogs[locale]?.[english],
        ),
    };
  },
};
