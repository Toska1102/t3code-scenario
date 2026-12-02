import { DEFAULT_CLIENT_SETTINGS, type ClientSettings } from "@t3tools/contracts";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { updateDesktopClientSettings } from "../clientSettings";
import { hostedLanguages } from "./hosted";
import { readLanguage, saveLanguage } from "./runtime";

const key = "t3code:client-settings:v1";

afterEach(() => {
  localStorage.removeItem(key);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each([
  ["en", ["zh-CN"], "en"],
  ["pt-BR", ["en-US"], "pt-BR"],
  ["system", ["zh-CN"], "zh"],
  ["future-language", ["ja-JP"], "ja"],
  ["system", ["zh-Hant-TW", "fr-FR"], "fr"],
  ["system", ["zh-TW"], "en"],
] as const)(
  "resolves hosted workbench preference %s through the upstream web locale list",
  async (preference, languages, expected) => {
    vi.spyOn(navigator, "languages", "get").mockReturnValue(languages);
    expect((await hostedLanguages.load(preference)).locale).toBe(expected);
  },
);

it("reuses an upstream translation and keeps Pencil copy for Simplified Chinese", async () => {
  const { t: es } = await hostedLanguages.load("es");
  const { t: zh } = await hostedLanguages.load("zh");
  expect(es("下载", "Download")).toBe("Descargar");
  expect(zh("Agent 团队工作台 / 项目", "Agent Team Workbench / Projects")).toBe(
    "Agent 团队工作台 / 项目",
  );
});

it("localizes workbench-specific copy without translating its interpolated value", async () => {
  const { t: fr } = await hostedLanguages.load("fr");
  const { t: zh } = await hostedLanguages.load("zh");
  const values = { time: "02:15 PM" };
  expect(fr("上次检查 {time}", "Last checked {time}", values)).toBe(
    "Dernière vérification : 02:15 PM",
  );
  expect(zh("上次检查 {time}", "Last checked {time}", values)).toBe("上次检查 02:15 PM");
});

it("updates only the language in upstream browser settings", async () => {
  expect(await readLanguage()).toBe("en");
  const old = { language: "future-language", timestampFormat: "12-hour", futureSetting: { a: 1 } };
  localStorage.setItem(key, JSON.stringify(old));
  expect(await readLanguage()).toBe(old.language);
  await saveLanguage("ja");
  expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ ...old, language: "ja" });
});

it("leaves invalid browser settings intact", async () => {
  const corrupt = '{"wordWrap":"invalid"}';
  localStorage.setItem(key, corrupt);
  await expect(readLanguage()).rejects.toThrow();
  await expect(saveLanguage("zh")).rejects.toThrow();
  expect(localStorage.getItem(key)).toBe(corrupt);
});

it("does not overwrite browser preferences after a transient read failure", async () => {
  const previous = '{"language":"fr","timestampFormat":"12-hour"}';
  localStorage.setItem(key, previous);
  vi.spyOn(Storage.prototype, "getItem").mockImplementationOnce(() => {
    throw new Error("Storage unavailable");
  });
  await expect(saveLanguage("zh")).rejects.toThrow("Storage unavailable");
  expect(localStorage.getItem(key)).toBe(previous);
});

it("loads and merges the latest desktop settings through the bridge", async () => {
  localStorage.setItem(key, '{"language":"fr"}');
  const initial = { ...DEFAULT_CLIENT_SETTINGS, language: "de" };
  const newer = { ...initial, timestampFormat: "12-hour" as const };
  const getClientSettings = vi.fn().mockResolvedValueOnce(initial).mockResolvedValueOnce(newer);
  const setClientSettings = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("desktopBridge", { getClientSettings, setClientSettings });
  expect(await readLanguage()).toBe("de");
  await saveLanguage("zh");
  expect(setClientSettings).toHaveBeenCalledExactlyOnceWith({ ...newer, language: "zh" });
  expect(localStorage.getItem(key)).toBe('{"language":"fr"}');
  getClientSettings.mockRejectedValueOnce(new Error("Unavailable"));
  await expect(saveLanguage("en")).rejects.toThrow("Unavailable");
  expect(setClientSettings).toHaveBeenCalledTimes(1);
});

it("preserves both desktop preferences when language and quit mode change together", async () => {
  let settings: ClientSettings = { ...DEFAULT_CLIENT_SETTINGS, timestampFormat: "12-hour" };
  vi.stubGlobal("desktopBridge", {
    getClientSettings: async () => settings,
    setClientSettings: async (next: ClientSettings) => {
      settings = next;
    },
  });
  await Promise.all([saveLanguage("ja"), updateDesktopClientSettings({ confirmQuit: "direct" })]);
  expect(settings).toMatchObject({
    language: "ja",
    confirmQuit: "direct",
    timestampFormat: "12-hour",
  });
});
