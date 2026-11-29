import { ClientSettingsSchema } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export const CLIENT_SETTINGS_STORAGE_KEY = "t3code:client-settings:v1";
const clientSettingsJson = Schema.fromJsonString(ClientSettingsSchema);

export function readBrowserLanguageSettings() {
  const raw = window.localStorage.getItem(CLIENT_SETTINGS_STORAGE_KEY);
  return raw === null ? null : Schema.decodeSync(clientSettingsJson)(raw);
}

export function writeBrowserClientLanguage(language: string): void {
  const storage = window.localStorage;
  const existing = storage.getItem(CLIENT_SETTINGS_STORAGE_KEY);
  if (existing !== null) Schema.decodeSync(clientSettingsJson)(existing);
  // Keep fields added by newer clients when only the language changes.
  const settings = existing === null ? {} : JSON.parse(existing);
  storage.setItem(CLIENT_SETTINGS_STORAGE_KEY, JSON.stringify({ ...settings, language }));
}

/** Storage events fire only for other tabs' writes; a null key means storage was cleared. */
export function subscribeBrowserClientSettingsWrites(onChange: () => void): () => void {
  if (typeof window === "undefined") {
    return () => undefined;
  }
  const handleStorage = (event: StorageEvent) => {
    if (event.key === CLIENT_SETTINGS_STORAGE_KEY || event.key === null) {
      onChange();
    }
  };
  const target = window;
  target.addEventListener("storage", handleStorage);
  return () => target.removeEventListener("storage", handleStorage);
}
