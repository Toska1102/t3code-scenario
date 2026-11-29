import { it } from "vite-plus/test";
import { commands } from "vite-plus/test/browser";

import "../test/languageProtocol";

it("restores and switches the production workbench language in Chromium", async () => {
  await commands.verifyWorkbenchLanguage();
});
