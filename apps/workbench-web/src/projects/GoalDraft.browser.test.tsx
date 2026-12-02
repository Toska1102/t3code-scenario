import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { rootGoalUploadBrowser } from "../../test/rootGoalUploadBrowser";
import { ProjectChatScope } from "./ProjectChat";
import { ProjectDetail } from "./ProjectDetail";
import { RootGoalTask } from "./RootGoalTask";
import { parseProductRoute } from "./productRoutes";

it("creates a draft from the project, previews its split, and starts it only on confirmation", async () => {
  await page.viewport(1440, 900);
  await using fixture = await rootGoalUploadBrowser();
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
  expect(await fixture.readAgentBytes()).toEqual([]);

  await using screen = await render(
    <ProjectChatScope projectId={fixture.project.id}>
      <RootGoalTask project={fixture.project} taskId={taskId} />
    </ProjectChatScope>,
  );
  const draft = screen.getByRole("region", { name: "任务草稿" });
  const materialBytes = new TextEncoder().encode("预算底稿内容");
  await userEvent.upload(
    draft.getByLabelText("目标附件", { exact: true }),
    new File([materialBytes], "预算.txt", { type: "text/plain" }),
  );
  await expect.element(draft.getByText("已附上", { exact: true })).toBeVisible();
  await userEvent.fill(draft.getByRole("textbox", { name: "目标", exact: true }), "核实预算");
  await userEvent.fill(draft.getByRole("textbox", { name: "交付物" }), "一页摘要");
  await userEvent.click(draft.getByRole("button", { name: "生成拆分预览" }));
  const preview = draft.getByRole("list", { name: "拆分预览" });
  await expect.element(preview.getByText("Evidence", { exact: true })).toBeVisible();
  await expect.element(preview.getByText("leaf", { exact: true })).toBeVisible();
  const planning = await fixture.readAgentBytes();
  expect(planning.map(({ stage }) => stage)).toEqual(["plan"]);
  expect(planning[0]!.bytes).toEqual([new TextDecoder().decode(materialBytes)]);

  await userEvent.click(draft.getByRole("button", { name: "确认启动" }));
  await expect.element(screen.getByRole("link", { name: "预览结果" })).toBeVisible();
  await expect.element(screen.getByRole("region", { name: "任务草稿" })).not.toBeInTheDocument();
  expect((await fixture.readAgentBytes()).map(({ stage }) => stage)).toEqual([
    "plan",
    "leaf",
    "synthesis",
  ]);
  window.history.replaceState({}, "", "/");
});
