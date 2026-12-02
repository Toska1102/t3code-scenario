import { it } from "vite-plus/test";
import { commands } from "vite-plus/test/browser";

it("switches the Workbench theme in Preferences and restores it on reopening", async () => {
  await commands.verifyWorkbenchTheme();
});

it("restores and switches the production workbench language in Chromium", async () => {
  await commands.verifyWorkbenchLanguage();
});
