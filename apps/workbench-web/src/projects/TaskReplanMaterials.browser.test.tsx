import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { rootGoalUploadBrowser } from "../../test/rootGoalUploadBrowser";
import { ProjectChatScope } from "./ProjectChat";
import { ProjectDetail } from "./ProjectDetail";
import { RootGoalTask } from "./RootGoalTask";
import { parseProductRoute } from "./productRoutes";

it("promotes only the checked replan attachment and keeps the other planning-only", async () => {
  await page.viewport(1440, 900);
  await using fixture = await rootGoalUploadBrowser(false, false, true);
  window.history.replaceState({}, "", "/");
  let taskId: string;
  {
    await using screen = await render(
      <ProjectChatScope projectId={fixture.project.id}>
        <ProjectDetail
          projectId={fixture.project.id}
          refresh={0}
          mounts={{}}
          onOrganization={() => {}}
          onSettings={() => {}}
        />
      </ProjectChatScope>,
    );
    const tasks = screen.getByRole("region", { name: "项目任务", exact: true });
    await userEvent.click(tasks.getByRole("button", { name: "新建任务", exact: true }));
    await expect.poll(() => parseProductRoute(window.location.hash).page).toBe("goal-task");
    const route = parseProductRoute(window.location.hash);
    if (route.page !== "goal-task") throw new Error("New task did not open its draft.");
    taskId = route.taskId;
  }
  {
    await using screen = await render(
      <ProjectChatScope projectId={fixture.project.id}>
        <RootGoalTask project={fixture.project} taskId={taskId} />
      </ProjectChatScope>,
    );
    const draft = screen.getByRole("region", { name: "任务草稿" });
    await userEvent.fill(draft.getByRole("textbox", { name: "目标", exact: true }), "核实预算");
    await userEvent.click(draft.getByRole("button", { name: "生成拆分预览" }));
    await expect.element(draft.getByRole("button", { name: "查看完整计划" })).toBeVisible();
    await userEvent.click(draft.getByRole("button", { name: "查看完整计划" }));
    const plan = screen.getByRole("dialog", { name: /完整计划/ });
    await userEvent.click(plan.getByRole("button", { name: "确认并开始执行" }));
  }

  await using screen = await render(
    <ProjectChatScope projectId={fixture.project.id}>
      <RootGoalTask project={fixture.project} taskId={taskId} />
    </ProjectChatScope>,
  );
  const composer = screen.getByRole("textbox", { name: /发给/ });
  await expect.element(composer).toBeVisible();
  const uploads: string[] = [];
  const changes: string[] = [];
  const transport = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const response = await transport(input, init);
    if (
      init?.method === "POST" &&
      new URL(url, window.location.href).pathname.endsWith("/materials")
    )
      uploads.push(
        ((await response.clone().json()) as { material: { materialId: string } }).material
          .materialId,
      );
    if (
      init?.method === "POST" &&
      typeof init.body === "string" &&
      new URL(url, window.location.href).pathname.endsWith("/task-changes")
    )
      changes.push(init.body);
    return response;
  }) as typeof fetch;
  try {
    await userEvent.click(composer);
    await userEvent.keyboard("=");
    const option = screen.getByRole("option");
    await expect.element(option).toBeVisible();
    await userEvent.click(option);
    await expect.element(screen.getByText(/范围：当前任务/)).toBeVisible();
    await userEvent.upload(screen.getByLabelText("补充材料（可选）", { exact: true }), [
      new File(["selected bytes"], "selected.txt", { type: "text/plain" }),
      new File(["planning bytes"], "planning.txt", { type: "text/plain" }),
    ]);
    const selectedBox = screen.getByRole("checkbox", { name: /selected\.txt/ });
    await expect.element(selectedBox).toBeEnabled();
    await expect.element(screen.getByRole("checkbox", { name: /planning\.txt/ })).toBeEnabled();
    await userEvent.click(selectedBox);
    await expect.element(selectedBox).toBeChecked();
    await expect.poll(() => uploads.length, { timeout: 10_000 }).toBe(2);
    await userEvent.fill(composer, "只做研究");
    await userEvent.click(screen.getByRole("button", { name: /发送/ }));
    await expect.poll(() => changes.length, { timeout: 10_000 }).toBe(1);
    const body = JSON.parse(changes[0]!) as {
      materialIds: string[];
      planningMaterialIds: string[];
    };
    expect(body.materialIds).toEqual([uploads[0]]);
    expect([...body.planningMaterialIds].sort()).toEqual([...uploads].sort());
  } finally {
    globalThis.fetch = transport;
  }
});
