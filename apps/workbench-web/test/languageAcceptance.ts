// @effect-diagnostics nodeBuiltinImport:off - The Playwright command builds into a disposable directory on its Node host.
import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { BrowserContext } from "playwright";
import { build, preview, type PreviewServer } from "vite-plus";
import type { BrowserCommandContext } from "vite-plus/test/node";

declare module "vite-plus/test/browser" {
  interface BrowserCommands {
    startWorkbenchLanguageServer(): Promise<string>;
    stopWorkbenchLanguageServer(): Promise<void>;
    verifyWorkbenchLanguage(origin: string): Promise<void>;
  }
}

let server: PreviewServer | undefined;
let outDir: string | undefined;

export const languageCommands = {
  async startWorkbenchLanguageServer() {
    const root = new URL("../", import.meta.url).pathname;
    outDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "workbench-language-"));
    const config = { root, build: { outDir }, logLevel: "error" } as const;
    await build(config);
    server = await preview({
      ...config,
      preview: { host: "127.0.0.1", port: 0 },
    });
    return server.resolvedUrls!.local[0]!;
  },
  async stopWorkbenchLanguageServer() {
    await server?.close();
    server = undefined;
    if (outDir) await NodeFSP.rm(outDir, { recursive: true, force: true });
    outDir = undefined;
  },
  async verifyWorkbenchLanguage(context: BrowserCommandContext, origin: string) {
    const browser = context.context.browser()!;
    const contextProfile = await browser.newContext({ locale: "zh-CN" });
    await using _cleanup = { [Symbol.asyncDispose]: () => contextProfile.close() };
    const page = await contextProfile.newPage();
    let paired = false;
    const project = { id: "example", name: "项目名称 *", workDirectory: null, teamId: "one" };
    const stubApi = (profile: BrowserContext) =>
      profile.route("**/api/**", async (route) => {
        const { pathname } = new URL(route.request().url());
        if (pathname === "/api/auth/session")
          return route.fulfill({ json: { authenticated: paired } });
        if (pathname === "/api/workbench/teams") {
          return route.fulfill({
            json: { teams: [{ id: "one", name: "团队总览", description: null }] },
          });
        }
        if (pathname === "/api/workbench/agents")
          return route.fulfill({ json: { totalCount: 0, availableCount: 0 } });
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
    await stubApi(contextProfile);
    const storageKey = "t3code:client-settings:v1";
    await page.goto(new URL("/index.html", origin).href);
    NodeAssert.equal(await page.evaluate(() => navigator.language), "zh-CN");
    await page.getByRole("heading", { name: "Connect to the workbench" }).waitFor();
    await page.evaluate((key) => {
      localStorage.setItem(key, JSON.stringify({ language: "fr", timestampFormat: "12-hour" }));
    }, storageKey);
    await page.reload();
    const chinesePicker = page.getByRole("combobox");
    await chinesePicker.waitFor();
    NodeAssert.deepEqual(
      await chinesePicker
        .locator("option")
        .evaluateAll((options) =>
          options.map((option) => [option.getAttribute("value"), option.textContent]),
        ),
      [
        ["en", "English"],
        ["zh", "中文（简体）"],
      ],
    );
    NodeAssert.equal(await chinesePicker.inputValue(), "zh");
    await page.getByRole("heading", { name: "连接工作台" }).waitFor();
    await page.waitForSelector('html[lang="zh"]', { state: "attached" });
    await chinesePicker.selectOption("en");
    await page.getByRole("heading", { name: "Connect to the workbench" }).waitFor();
    await page.getByLabel("Pairing credential", { exact: true }).waitFor();
    paired = true;
    await page.reload();
    await page.getByRole("heading", { name: "Team overview" }).waitFor();
    await page.getByRole("heading", { name: "团队总览" }).waitFor();
    const languagePicker = page.getByRole("combobox", { name: "Language", exact: true });
    const viewport = page.viewportSize()!;
    if (await page.evaluate(() => CSS.supports("appearance", "base-select"))) {
      for (const width of [1440, 768, 390, 320]) {
        await page.setViewportSize({ width, height: viewport.height });
        const alignment = await languagePicker.evaluate((select) => {
          const trigger = select.getBoundingClientRect();
          const label = select.parentElement!.querySelector("span")!.getBoundingClientRect();
          const style = getComputedStyle(select);
          return {
            offset: Math.abs((trigger.top + trigger.bottom - label.top - label.bottom) / 2),
            align: style.alignItems,
            padding: style.paddingBlockStart,
          };
        });
        NodeAssert.ok(alignment.offset < 1, JSON.stringify(alignment));
        NodeAssert.equal(alignment.align, "center");
        NodeAssert.equal(alignment.padding, "0px");
        await languagePicker.click();
        const bounds = await languagePicker.evaluate((select) => {
          const trigger = select.getBoundingClientRect();
          const option = select.querySelector("option")!.getBoundingClientRect();
          const menu = getComputedStyle(select, "::picker(select)");
          const left =
            option.left - parseFloat(menu.paddingLeft) - parseFloat(menu.borderLeftWidth);
          const right =
            option.right + parseFloat(menu.paddingRight) + parseFloat(menu.borderRightWidth);
          return { trigger: { left: trigger.left, right: trigger.right }, left, right };
        });
        NodeAssert.ok(Math.abs(bounds.trigger.left - bounds.left) < 1, JSON.stringify(bounds));
        NodeAssert.ok(Math.abs(bounds.trigger.right - bounds.right) < 1, JSON.stringify(bounds));
        await page.keyboard.press("Escape");
        await page.locator(".workbench-language-picker:not(:open)").waitFor();
      }
      await page.setViewportSize(viewport);
    }
    await page.getByRole("link", { name: "View all projects →" }).click();
    await page.getByRole("heading", { name: "Projects", exact: true }).waitFor();
    await page.getByRole("link", { name: "Edit project", exact: true }).click();
    const nameField = page.getByRole("textbox", { name: "Project name *", exact: true });
    NodeAssert.equal(await nameField.inputValue(), "项目名称 *");
    const editUrl = page.url();
    await nameField.fill("团队总览");
    await page.getByLabel("Language", { exact: true }).selectOption("zh");
    const chineseName = page.getByRole("textbox", { name: "项目名称 *", exact: true });
    NodeAssert.equal(await chineseName.inputValue(), "团队总览");
    await page.getByRole("button", { name: "保存", exact: true }).waitFor();
    const secondTab = await contextProfile.newPage();
    await secondTab.goto(new URL("/index.html", origin).href);
    await secondTab.getByLabel("语言", { exact: true }).selectOption("en");
    await page.getByRole("heading", { name: "Edit project", exact: true }).waitFor();
    NodeAssert.equal(
      await page.getByRole("textbox", { name: "Project name *", exact: true }).inputValue(),
      "团队总览",
    );

    NodeAssert.deepEqual(
      await page.evaluate((key) => JSON.parse(localStorage.getItem(key)!), storageKey),
      { language: "en", timestampFormat: "12-hour" },
    );

    const legacyProfile = await browser.newContext({ locale: "ja-JP" });
    await using _legacyCleanup = { [Symbol.asyncDispose]: () => legacyProfile.close() };
    await stubApi(legacyProfile);
    await legacyProfile.addInitScript((key) => {
      localStorage.setItem(key, JSON.stringify({ language: "fr", timestampFormat: "12-hour" }));
    }, storageKey);
    const legacyPage = await legacyProfile.newPage();
    await legacyPage.goto(editUrl);
    await legacyPage.getByRole("heading", { name: "Edit project", exact: true }).waitFor();
    NodeAssert.equal(await legacyPage.getByLabel("Language", { exact: true }).inputValue(), "en");
    NodeAssert.deepEqual(
      await legacyPage.evaluate((key) => JSON.parse(localStorage.getItem(key)!), storageKey),
      { language: "fr", timestampFormat: "12-hour" },
    );
    NodeAssert.equal(
      await legacyPage.getByRole("textbox", { name: "Project name *", exact: true }).inputValue(),
      "项目名称 *",
    );
  },
};
