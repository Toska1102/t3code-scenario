import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts";
import { readDesktopClientSettings, updateDesktopClientSettings } from "../clientSettings";
import {
  readBrowserLanguageSettings,
  subscribeBrowserClientSettingsWrites,
  writeBrowserClientLanguage,
} from "../../../web/src/browserClientLanguage";
import type { Translate } from "./copy";

interface LanguageSelection {
  language: string;
  locale: string;
  t: Translate;
}

export interface LanguageOption {
  value: string;
  label: string;
  lang?: string;
}

export interface WorkbenchLanguages {
  options: (t: Translate) => readonly LanguageOption[];
  load: (preference: string) => LanguageSelection | Promise<LanguageSelection>;
}

export async function readLanguage(): Promise<string> {
  const settings = window.desktopBridge
    ? await readDesktopClientSettings()
    : readBrowserLanguageSettings();
  return settings?.language ?? DEFAULT_CLIENT_SETTINGS.language;
}

export async function initialLanguage(languages: WorkbenchLanguages) {
  return languages.load(await readLanguage().catch(() => DEFAULT_CLIENT_SETTINGS.language));
}

export async function saveLanguage(language: string): Promise<void> {
  if (window.desktopBridge) {
    await updateDesktopClientSettings({ language });
  } else {
    writeBrowserClientLanguage(language);
  }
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
