// @effect-diagnostics nodeBuiltinImport:off - plain Node script CI runs against the built client.
// Boots the built Workbench in headless Chromium and fails on its startup error screen.
// Source-level browser tests never run the production chunk graph, where boot breaks hide.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { chromium } from "playwright";

const distDir = NodeURL.fileURLToPath(new URL("../../workbench-web/dist/", import.meta.url));
const origin = "http://t3-boot.test";
const timeoutMs = 60_000;

if (!NodeFS.existsSync(NodePath.join(distDir, "index.html"))) {
  console.error(`No Workbench build at ${distDir}. Build @t3tools/workbench-web first.`);
  process.exit(1);
}

const browser = await chromium.launch();
try {
  for (const { locale, systemLanguage } of [
    { locale: "en-US", systemLanguage: false },
    { locale: "zh-CN", systemLanguage: true },
  ]) {
    const page = await browser.newPage({ locale });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.stack ?? error.message));
    page.on("console", (message) => {
      if (message.type() === "error") errors.push(message.text());
    });

    if (systemLanguage) {
      await page.addInitScript(() => {
        localStorage.setItem("t3code:client-settings:v1", JSON.stringify({ language: "system" }));
      });
    }
    await page.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname === "/api/auth/session") {
        return route.fulfill({ json: { authenticated: false } });
      }
      const file = NodePath.join(distDir, decodeURIComponent(url.pathname));
      const isAsset =
        file.startsWith(distDir) && NodeFS.statSync(file, { throwIfNoEntry: false })?.isFile();
      if (isAsset) return route.fulfill({ path: file });
      if (route.request().isNavigationRequest()) {
        return route.fulfill({ path: NodePath.join(distDir, "index.html") });
      }
      return route.fulfill({ status: 404 });
    });

    try {
      await page.goto(`${origin}/`);
      const settled = await page.waitForSelector(
        '[data-workbench-ready="connection"] input[name="credential"], #workbench-boot-error',
        { timeout: timeoutMs },
      );
      if (await settled.evaluate((node) => node.id === "workbench-boot-error")) {
        throw new Error("The startup error screen appeared.");
      }
      console.log(`The built Workbench mounted its connection form (${locale}).`);
    } catch (error) {
      console.error(`The built Workbench failed to boot (${locale}):`, error);
      for (const message of errors) console.error(message);
      process.exitCode = 1;
    } finally {
      await page.close();
    }
  }
} finally {
  await browser.close();
}
