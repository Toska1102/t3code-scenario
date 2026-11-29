import { createServer, type ViteDevServer } from "vite-plus";
import type { BrowserCommandContext } from "vite-plus/test/node";
import * as NodeAssert from "node:assert/strict";

declare module "vite-plus/test/browser" {
  interface BrowserCommands {
    startWorkbenchLanguageServer(): Promise<string>;
    stopWorkbenchLanguageServer(): Promise<void>;
    verifyWorkbenchLanguage(origin: string): Promise<void>;
  }
}

let server: ViteDevServer | undefined;

export const languageCommands = {
  async startWorkbenchLanguageServer() {
    server = await createServer({
      root: new URL("../", import.meta.url).pathname,
      server: { host: "127.0.0.1", port: 0, hmr: false },
      logLevel: "error",
    });
    await server.listen();
    return server.resolvedUrls!.local[0]!;
  },
  async stopWorkbenchLanguageServer() {
    await server?.close();
    server = undefined;
  },
  async verifyWorkbenchLanguage(context: BrowserCommandContext, origin: string) {
    const browser = context.context.browser()!;
    const contextProfile = await browser.newContext({ locale: "zh-CN" });
    await using _cleanup = { [Symbol.asyncDispose]: () => contextProfile.close() };
    const page = await contextProfile.newPage();
    let paired = false;
    await contextProfile.route("**/api/**", async (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname === "/api/auth/session")
        return route.fulfill({ json: { authenticated: paired } });
      if (pathname === "/api/workbench/teams") {
        return route.fulfill({
          json: { teams: [{ id: "one", name: "团队总览", description: null }] },
        });
      }
      const project = { id: "example", name: "项目名称 *", workDirectory: null, teamId: "one" };
      if (pathname === "/api/workbench/projects") {
        return route.fulfill({
          json: { projects: [{ ...project, taskCount: 0, workflowCount: 0 }] },
        });
      }
      if (pathname === "/api/workbench/projects/example") return route.fulfill({ json: project });
      if (pathname === "/api/workbench/summary") {
        return route.fulfill({ json: { teams: 1, projects: 0, tasks: 0 } });
      }
      return route.fulfill({ status: 404, json: {} });
    });
    const storageKey = "t3code:client-settings:v1";
    await page.goto(new URL("/index.html", origin).href);
    NodeAssert.equal(await page.evaluate(() => navigator.language), "zh-CN");
    await page.getByRole("heading", { name: "Connect to the workbench" }).waitFor();
    await page.evaluate((key) => {
      localStorage.setItem(key, JSON.stringify({ language: "system", timestampFormat: "12-hour" }));
    }, storageKey);
    await page.reload();
    await page.getByRole("heading", { name: "连接工作台" }).waitFor();
    await page.waitForSelector('html[lang="zh"]', { state: "attached" });
    await page.getByLabel("语言", { exact: true }).selectOption("en");
    await page.getByRole("heading", { name: "Connect to the workbench" }).waitFor();
    await page.getByLabel("Pairing credential", { exact: true }).waitFor();
    paired = true;
    await page.reload();
    await page.getByRole("heading", { name: "Team overview" }).waitFor();
    await page.getByRole("heading", { name: "团队总览" }).waitFor();
    await page.getByRole("link", { name: "View all projects →" }).click();
    await page.getByRole("heading", { name: "Projects", exact: true }).waitFor();
    await page.getByLabel("Language", { exact: true }).selectOption("fr");
    await page.getByRole("heading", { name: "Projets", exact: true }).waitFor();
    const persisted = await page.evaluate(
      (key) => JSON.parse(localStorage.getItem(key)!),
      storageKey,
    );
    NodeAssert.deepEqual(persisted, { language: "fr", timestampFormat: "12-hour" });
    await page.getByRole("link", { name: "Modifier le projet", exact: true }).click();
    const nameField = page.getByRole("textbox", { name: "Nom du projet *", exact: true });
    NodeAssert.equal(await nameField.inputValue(), "项目名称 *");
    await nameField.fill("团队总览");
    await page.getByLabel("Langue", { exact: true }).selectOption("zh");
    const chineseName = page.getByRole("textbox", { name: "项目名称 *", exact: true });
    NodeAssert.equal(await chineseName.inputValue(), "团队总览");
    await page.getByRole("button", { name: "保存", exact: true }).waitFor();
    const secondTab = await contextProfile.newPage();
    await secondTab.goto(new URL("/index.html", origin).href);
    await secondTab.getByLabel("语言", { exact: true }).selectOption("system");
    await page.locator('select option[value="system"]:checked').waitFor({ state: "attached" });
    await secondTab.getByLabel("语言", { exact: true }).selectOption("en");
    await page.getByRole("heading", { name: "Edit project", exact: true }).waitFor();
    NodeAssert.equal(
      await page.getByRole("textbox", { name: "Project name *", exact: true }).inputValue(),
      "团队总览",
    );
  },
};
