import translations from "./translations.json";

export const catalogs: Readonly<Record<string, Readonly<Record<string, string | undefined>>>> =
  translations;
