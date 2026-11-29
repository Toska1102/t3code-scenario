import { expect, it, vi } from "vite-plus/test";
import type { Locator } from "playwright-core";

import { checkDesktopWorkbench } from "./lib/desktop-workbench-launch.ts";

it("checks the authenticated workbench through a saved project and reload instead of the legacy sidebar", async () => {
  const element = {
    waitFor: vi.fn(async () => {}),
    click: vi.fn(async () => {}),
    fill: vi.fn(async () => {}),
    selectOption: vi.fn(async () => []),
  };
  const page = {
    getByRole: vi.fn(() => element as unknown as Locator),
    getByLabel: vi.fn(() => element as unknown as Locator),
    reload: vi.fn(async () => null),
    locator: vi.fn(() => {
      throw new Error("Legacy sidebar is not the default UI");
    }),
    getByText: vi.fn(() => element as unknown as Locator),
  };
  await checkDesktopWorkbench(page, 60_000, vi.fn());
  expect(page.getByRole.mock.calls).toEqual([
    ["combobox"],
    ["heading", { name: "团队总览", exact: true }],
    ["link", { name: "查看全部项目 →", exact: true }],
    ["link", { name: "新建项目", exact: true }],
    ["button", { name: "保存", exact: true }],
    ["heading", { name: "Release launch check", exact: true }],
    ["heading", { name: "Release launch check", exact: true }],
  ]);
  expect(page.getByLabel).toHaveBeenCalledWith("项目名称 *", { exact: true });
  expect(element.fill).toHaveBeenCalledWith("Release launch check", { timeout: 60_000 });
  expect(element.selectOption).toHaveBeenCalledWith("zh", { timeout: 60_000 });
  expect(page.reload).toHaveBeenCalledOnce();
  expect(page.locator).not.toHaveBeenCalled();
});
