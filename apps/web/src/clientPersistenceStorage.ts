import { ClientSettingsSchema, type ClientSettings } from "@t3tools/contracts";

import { getLocalStorageItem, setLocalStorageItem } from "./hooks/useLocalStorage";
import * as Schema from "effect/Schema";

const clientSettingsJson = Schema.fromJsonString(ClientSettingsSchema);

const CLIENT_SETTINGS_STORAGE_KEY = "t3code:client-settings:v1";

function hasWindow(): boolean {
  return typeof window !== "undefined";
}

export function readBrowserClientSettings(): ClientSettings | null {
  if (!hasWindow()) {
    return null;
  }

  return getLocalStorageItem(CLIENT_SETTINGS_STORAGE_KEY, ClientSettingsSchema);
}

export function writeBrowserClientSettings(settings: ClientSettings): void {
  if (!hasWindow()) {
    return;
  }

  setLocalStorageItem(CLIENT_SETTINGS_STORAGE_KEY, settings, ClientSettingsSchema);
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
  if (!hasWindow()) {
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
