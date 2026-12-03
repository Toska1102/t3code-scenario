import { WorkbenchGoalSnapshot } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { rootGoalUploadBrowser } from "../../test/rootGoalUploadBrowser";
import { ProjectChatScope } from "./ProjectChat";
import { RootGoalTask } from "./RootGoalTask";
import { rootGoalClient } from "./rootGoalClient";

const decodeResult = Schema.decodeUnknownSync(WorkbenchGoalSnapshot.fields.result);

it("requires a new review and downloads the confirmed round's formal delivery", async () => {
  await page.viewport(1440, 900);
  await using fixture = await rootGoalUploadBrowser(true, true);
  const { id: projectId } = fixture.project;
  const taskId = await rootGoalClient.create(
    projectId,
    { goal: "Verify the meter reading", requestId: "replan-review-delivery" },
    new AbortController().signal,
  );
  const read = () => rootGoalClient.read(projectId, taskId, new AbortController().signal);
  await using screen = await render(
    <ProjectChatScope projectId={projectId}>
      <RootGoalTask project={fixture.project} taskId={taskId} />
    </ProjectChatScope>,
  );
  const review = screen.getByRole("region", { name: "待审产出" });
  await expect.element(review.getByText("leaf · #1", { exact: true })).toBeVisible();
  const original = await read();

  const composer = screen.getByRole("textbox", { name: /发给/ });
  await userEvent.click(composer);
  await userEvent.keyboard("=");
  await userEvent.click(screen.getByRole("listbox").getByRole("option"));
  await userEvent.fill(composer, "核对校准记录后再给出读数结论");
  await userEvent.click(screen.getByRole("button", { name: /发送给/ }));
  const view = screen.getByRole("button", { name: "查看完整计划", exact: true });
  await expect.element(view).toBeVisible();
  await userEvent.click(view);
  const confirmation = screen.getByRole("dialog", { name: /完整计划/ });
  await userEvent.click(confirmation.getByRole("button", { name: "结束旧轮并开始新版" }));

  await expect.element(review.getByText("leaf · #2", { exact: true })).toBeVisible();
  const awaiting = await read();
  expect(awaiting.execution?.workflowVersionId).not.toBe(original.execution?.workflowVersionId);
  expect(awaiting.execution?.runId).not.toBe(original.execution?.runId);
  expect(awaiting.result).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "通过", exact: true }));

  const download = screen.getByRole("button", { name: "下载结果", exact: true });
  await expect.element(download).toBeVisible();
  const artifact = vi.spyOn(URL, "createObjectURL");
  try {
    await userEvent.click(download);
    expect(artifact).toHaveBeenCalledOnce();
    const blob = artifact.mock.calls[0]?.[0];
    if (!(blob instanceof Blob)) throw new Error("Expected a downloadable result.");
    expect(await blob.text()).toContain("Verified team conclusion");
    const result = decodeResult((await read()).result);
    expect(result?.planVersionId).toBe(awaiting.execution?.workflowVersionId);
    expect(result?.attempts).toContainEqual(
      expect.objectContaining({ stepId: "leaf", attempt: 2 }),
    );
  } finally {
    artifact.mockRestore();
  }
});
