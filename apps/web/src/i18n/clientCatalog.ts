import { decodeOptions, gtFallback, msg } from "gt-react";

import { DEFAULT_LOCALE, SUPPORTED_LOCALES } from "./locales";

const catalogs = new Map<string, Promise<Readonly<Record<string, unknown>>>>();

export function readGTLocale(locale: string) {
  if (locale === DEFAULT_LOCALE || !SUPPORTED_LOCALES.includes(locale)) {
    return Promise.resolve({});
  }
  let catalog = catalogs.get(locale);
  if (!catalog) {
    catalog = import(`./translations/${locale}.json`).then(
      (module: { default: Readonly<Record<string, unknown>> }) => module.default,
      (error: unknown) => {
        catalogs.delete(locale);
        throw error;
      },
    );
    catalogs.set(locale, catalog);
  }
  return catalog;
}

export function formatGTMessage(
  source: string,
  locale: string,
  values?: Readonly<Record<string, string | number>>,
  catalog?: Readonly<Record<string, unknown>>,
  curated?: string,
): string {
  const hash =
    curated === undefined && catalog ? decodeOptions(msg(source, values ?? {}))?.$_hash : undefined;
  const translated = hash ? catalog?.[hash] : undefined;
  const target = curated ?? (typeof translated === "string" ? translated : undefined);
  if (!values) return target ?? source;
  return gtFallback(target ?? source, {
    ...Object.fromEntries(Object.entries(values).map(([key, value]) => [key, String(value)])),
    $locale: target === undefined ? DEFAULT_LOCALE : locale,
  });
}
