import { afterAll, beforeAll, it } from "vite-plus/test";
import { commands } from "vite-plus/test/browser";

let origin: string;
beforeAll(async () => {
  origin = await commands.startWorkbenchLanguageServer();
});
afterAll(async () => {
  await commands.stopWorkbenchLanguageServer();
});

it("switches the Workbench theme in Preferences and restores it on reopening", async () => {
  await commands.verifyWorkbenchTheme(origin);
});

it("restores and switches the production workbench language in Chromium", async () => {
  await commands.verifyWorkbenchLanguage(origin);
});
