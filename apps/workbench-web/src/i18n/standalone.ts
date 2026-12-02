import { resolveLocale } from "@t3tools/client-runtime/locales";

import { interpolateCopy, nativeCopy, type Translate } from "./copy";
import type { WorkbenchLanguages } from "./runtime";

const options = [
  { value: "en", label: "English", lang: "en" },
  { value: "zh", label: "中文（简体）", lang: "zh" },
];
const locales = options.map(({ value }) => value);
const englishCopy: Translate = (_chinese, english, values) => interpolateCopy(english, values);

export const standaloneLanguages: WorkbenchLanguages = {
  options: () => options,
  load(preference) {
    const locale =
      locales.find((locale) => locale === preference) ??
      resolveLocale(
        preference,
        window.desktopBridge?.getPreferredSystemLanguages() ?? navigator.languages,
        locales,
        "en",
      );
    return { language: locale, locale, t: locale === "zh" ? nativeCopy : englishCopy };
  },
};
