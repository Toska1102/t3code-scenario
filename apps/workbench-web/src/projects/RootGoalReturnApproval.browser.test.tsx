import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { rootGoalUploadBrowser } from "../../test/rootGoalUploadBrowser";
import { RootGoalTask } from "./RootGoalTask";
import { ProjectChatScope } from "./ProjectChat";
import { rootGoalClient } from "./rootGoalClient";

/**
 * E13 through the real browser surface: real auth, real isolated SQLite and the review
 * component, with the reviewer seat pinned to the authenticated session (S45–S47).
 */
it("returns a reviewed output and later approves the new attempt through the browser", async () => {
  await page.viewport(1440, 900);
  await using fixture = await rootGoalUploadBrowser(true, true);
  const taskId = await rootGoalClient.create(
    fixture.project.id,
    { goal: "Return and later approve the meter reading", requestId: "browser-return-approval" },
    new AbortController().signal,
  );
  await using screen = await render(
    <ProjectChatScope projectId={fixture.project.id}>
      <RootGoalTask project={fixture.project} taskId={taskId} />
    </ProjectChatScope>,
  );

  await expect
    .element(
      screen.getByRole("region", { name: "待审产出" }).getByText("leaf · #1", { exact: true }),
    )
    .toBeVisible();
  // Return with a required reason: the reason is kept and the gate reopens on a new attempt.
  await userEvent.fill(screen.getByRole("textbox", { name: "退回原因（必填）" }), "读数来源不清");
  await userEvent.selectOptions(screen.getByRole("combobox", { name: "返工目标" }), "leaf");
  await userEvent.click(screen.getByRole("button", { name: "退回", exact: true }));

  await expect.element(screen.getByText("读数来源不清", { exact: true })).toBeVisible();
  await expect
    .element(
      screen.getByRole("region", { name: "待审产出" }).getByText("leaf · #2", { exact: true }),
    )
    .toBeVisible();

  // Only the new attempt's approval completes the goal.
  await userEvent.click(screen.getByRole("button", { name: "通过", exact: true }));
  await expect.element(screen.getByRole("link", { name: "预览结果" })).toBeVisible();
});
