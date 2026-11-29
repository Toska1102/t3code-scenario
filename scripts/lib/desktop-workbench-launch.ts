import type { Page } from "playwright-core";

export async function checkDesktopWorkbench(
  page: Pick<Page, "getByRole" | "getByLabel" | "reload">,
  timeout: number,
  onStep: (step: string) => void,
) {
  onStep("waiting for the authenticated workbench");
  await page.getByRole("combobox").selectOption("zh", { timeout });
  await page.getByRole("heading", { name: "团队总览", exact: true }).waitFor({ timeout });
  onStep("opening the project list");
  await page.getByRole("link", { name: "查看全部项目 →", exact: true }).click({ timeout });
  await page.getByRole("link", { name: "新建项目", exact: true }).click({ timeout });
  onStep("saving a workbench project");
  await page.getByLabel("项目名称 *", { exact: true }).fill("Release launch check", { timeout });
  await page.getByRole("button", { name: "保存", exact: true }).click({ timeout });
  await page
    .getByRole("heading", { name: "Release launch check", exact: true })
    .waitFor({ timeout });
  onStep("reading the saved project after a reload");
  await page.reload({ timeout });
  await page
    .getByRole("heading", { name: "Release launch check", exact: true })
    .waitFor({ timeout });
}
