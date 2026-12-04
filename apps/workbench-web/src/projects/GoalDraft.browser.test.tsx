import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { rootGoalUploadBrowser } from "../../test/rootGoalUploadBrowser";
import { GoalDraftPanel } from "./GoalDraftPanel";
import { GoalPlanDialog } from "./GoalPlanDialog";
import "../product-shell/productShell.css";
import { ProjectChatScope } from "./ProjectChat";
import { ProjectDetail } from "./ProjectDetail";
import { RootGoalTask } from "./RootGoalTask";
import { parseProductRoute } from "./productRoutes";

it("keeps confirmation within the viewport while a long plan scrolls", async () => {
  for (const width of [1440, 390]) {
    await page.viewport(width, 700);
    const onConfirm = vi.fn(async () => {});
    await using screen = await render(
      <GoalPlanDialog
        title="预算 · 完整计划"
        versionId="goal-plan/fixture"
        steps={Array.from({ length: 10 }, (_, index) => ({
          id: `step-${index}`,
          taskType: `核实预算 ${index + 1}`,
          role: "项目负责人",
          input: "核实预算表、发票和审批记录，列出每一处差异。".repeat(24),
          expectedOutput: "核对结果",
          dependsOn: [],
          reviews: [],
        }))}
        materials={[]}
        confirmLabel="确认并开始执行"
        onConfirm={onConfirm}
        onClose={() => {}}
      />,
    );
    const dialog = screen.getByRole("dialog", { name: /完整计划/ });
    const confirm = dialog.getByRole("button", { name: "确认并开始执行" });
    const element = dialog.element() as HTMLDialogElement;
    expect(element.scrollHeight).toBeGreaterThan(element.clientHeight);
    await expect.element(confirm).toBeInViewport();
    element.scrollTop = 300;
    await expect.element(confirm).toBeInViewport();
    expect(onConfirm).not.toHaveBeenCalled();
  }
});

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

  // A first-plan `=` keeps the text and points to plain descriptions; nothing is sent.
  const composer = screen.getByRole("textbox", { name: /发给/ });
  await userEvent.fill(composer, "= 改成两页");
  await expect.element(screen.getByText(/首版计划尚未确认/)).toBeVisible();
  await expect.element(composer).toHaveValue("= 改成两页");

  // Back to editing and Esc close the full plan without dispatching anything.
  const viewPlan = draft.getByRole("button", { name: "查看完整计划" });
  expect(
    viewPlan
      .element()
      .compareDocumentPosition(
        draft.getByRole("textbox", { name: "目标", exact: true }).element(),
      ) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  await userEvent.click(viewPlan);
  const dialog = screen.getByRole("dialog", { name: /完整计划/ });
  await expect.element(dialog.getByText("Evidence", { exact: true })).toBeVisible();
  await expect.element(dialog.getByText(/计划版本/)).toBeVisible();
  await expect.element(dialog.getByText("资料范围: 预算.txt")).toBeVisible();
  await userEvent.click(dialog.getByRole("button", { name: "返回修改" }));
  await expect.element(draft.getByRole("textbox", { name: "目标", exact: true })).toHaveFocus();
  await userEvent.click(viewPlan);
  await userEvent.keyboard("{Escape}");
  await expect.element(viewPlan).toHaveFocus();
  expect((await fixture.readAgentBytes()).map(({ stage }) => stage)).toEqual(["plan"]);

  // The first confirm is accepted but its receipt is lost; retrying replays the same intent.
  // The harness already spies on fetch; wrap its transport rather than the spy itself.
  const harnessFetch = vi.mocked(globalThis.fetch).getMockImplementation()!;
  const starts: unknown[] = [];
  vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
    const response = await harnessFetch(input, init);
    if (String(input).endsWith("/start")) {
      starts.push(JSON.parse(String(init?.body)));
      if (starts.length === 1) throw new TypeError("Failed to fetch");
    }
    return response;
  });
  await userEvent.click(viewPlan);
  const confirm = screen
    .getByRole("dialog", { name: /完整计划/ })
    .getByRole("button", { name: "确认并开始执行" });
  await userEvent.click(confirm);
  await expect
    .element(screen.getByRole("dialog", { name: /完整计划/ }).getByRole("alert"))
    .toBeVisible();
  await userEvent.click(confirm);
  await expect.element(screen.getByRole("link", { name: "预览结果" })).toBeVisible();
  await expect.element(screen.getByRole("region", { name: "任务草稿" })).not.toBeInTheDocument();
  expect((await fixture.readAgentBytes()).map(({ stage }) => stage)).toEqual([
    "plan",
    "leaf",
    "synthesis",
  ]);
  expect(starts).toHaveLength(2);
  expect(starts[1]).toEqual(starts[0]);
  vi.mocked(globalThis.fetch).mockImplementation(harnessFetch);
  window.history.replaceState({}, "", "/");
});

it("keeps separate drafts, resumes one from its task row and deletes only the other", async () => {
  await page.viewport(1440, 900);
  await using fixture = await rootGoalUploadBrowser();
  window.history.replaceState({}, "", "/");
  const project = (
    <ProjectChatScope projectId={fixture.project.id}>
      <ProjectDetail
        projectId={fixture.project.id}
        refresh={0}
        mounts={{}}
        onOrganization={() => {}}
        onSettings={() => {}}
      />
    </ProjectChatScope>
  );
  const newDraft = async () => {
    window.history.replaceState({}, "", "/");
    await using screen = await render(project);
    await userEvent.click(
      screen
        .getByRole("region", { name: "项目任务", exact: true })
        .getByRole("button", { name: "新建任务", exact: true }),
    );
    await expect.poll(() => parseProductRoute(window.location.hash).page).toBe("goal-task");
    const route = parseProductRoute(window.location.hash);
    if (route.page !== "goal-task") throw new Error("New task did not open its draft.");
    return route.taskId;
  };
  const a = await newDraft();
  {
    await using screen = await render(
      <ProjectChatScope projectId={fixture.project.id}>
        <RootGoalTask project={fixture.project} taskId={a} />
      </ProjectChatScope>,
    );
    const draft = screen.getByRole("region", { name: "任务草稿" });
    await userEvent.fill(draft.getByRole("textbox", { name: "目标", exact: true }), "草稿甲");
    await userEvent.click(draft.getByRole("button", { name: "生成拆分预览" }));
    await expect.element(draft.getByRole("list", { name: "拆分预览" })).toBeVisible();
  }
  const b = await newDraft();
  expect(b).not.toBe(a);
  {
    await using screen = await render(
      <ProjectChatScope projectId={fixture.project.id}>
        <RootGoalTask project={fixture.project} taskId={b} />
      </ProjectChatScope>,
    );
    const draft = screen.getByRole("region", { name: "任务草稿" });
    await userEvent.fill(draft.getByRole("textbox", { name: "目标", exact: true }), "草稿乙");
    await userEvent.click(draft.getByRole("button", { name: "保存草稿" }));
    await expect.element(draft.getByRole("button", { name: "保存草稿" })).not.toBeInTheDocument();
  }
  window.history.replaceState({}, "", "/");
  await using screen = await render(project);
  const tasks = screen.getByRole("region", { name: "项目任务", exact: true });
  await userEvent.click(tasks.getByRole("button", { name: "删除任务「草稿乙」？" }));
  await userEvent.click(
    screen.getByRole("dialog").getByRole("button", { name: "删除", exact: true }),
  );
  await expect.element(tasks.getByText("草稿乙")).not.toBeInTheDocument();
  const row = tasks.getByRole("link", { name: /草稿甲/ });
  await userEvent.click(row);
  await expect.poll(() => window.location.hash).toContain(encodeURIComponent(a));
  await using resumed = await render(
    <ProjectChatScope projectId={fixture.project.id}>
      <RootGoalTask project={fixture.project} taskId={a} />
    </ProjectChatScope>,
  );
  const draft = resumed.getByRole("region", { name: "任务草稿" });
  await expect
    .element(draft.getByRole("textbox", { name: "目标", exact: true }))
    .toHaveValue("草稿甲");
  await expect.element(draft.getByRole("list", { name: "拆分预览" })).toBeVisible();
  expect((await fixture.readAgentBytes()).map(({ stage }) => stage)).toEqual(["plan"]);
  window.history.replaceState({}, "", "/");
});

it("locks an open full plan to its version when a newer preview arrives", async () => {
  const starts: unknown[] = [];
  using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    if (String(input).endsWith("/start")) starts.push(JSON.parse(String(init?.body)));
    return Response.json({ taskId: "task-1" });
  });
  const snapshot = (version: string, expectedOutput: string) => ({
    taskId: "task-1",
    draft: { goal: "核实预算" },
    goal: "核实预算",
    status: "awaiting_start",
    message: "",
    result: null,
    execution: {
      executorName: "workbench-root-goal",
      executorVersion: 1,
      workflowVersionId: version,
    },
    steps: [
      {
        id: "leaf",
        nodeId: "leaf",
        input: "Research",
        dependsOn: [],
        expectedOutput,
        taskType: "research",
      },
    ],
  });
  await using screen = await render(
    <GoalDraftPanel
      projectId="project-1"
      snapshot={snapshot("v1", "旧产出")}
      onChanged={() => {}}
    />,
  );
  await userEvent.click(screen.getByRole("button", { name: "查看完整计划" }));
  const dialog = screen.getByRole("dialog", { name: /完整计划/ });
  await expect.element(dialog.getByText("计划版本 v1")).toBeVisible();
  await screen.rerender(
    <GoalDraftPanel
      projectId="project-1"
      snapshot={snapshot("v2", "新产出")}
      onChanged={() => {}}
    />,
  );
  await expect.element(dialog.getByText("计划版本 v1")).toBeVisible();
  await expect.element(dialog.getByText("旧产出")).toBeVisible();
  expect(dialog.getByText("新产出").elements()).toHaveLength(0);
  expect(dialog.getByRole("button", { name: "确认并开始执行" }).elements()).toHaveLength(0);
  await expect
    .poll(() => dialog.getByRole("alert").elements()[0]?.textContent)
    .toContain("已有更新的一版计划");
  await userEvent.click(dialog.getByRole("button", { name: "查看最新计划" }));
  await expect.element(dialog.getByText("计划版本 v2")).toBeVisible();
  await expect.element(dialog.getByText("新产出")).toBeVisible();
  await userEvent.click(dialog.getByRole("button", { name: "确认并开始执行" }));
  expect(starts).toEqual([{ requestId: "start/v2", planVersionId: "v2" }]);
});

it("lets a user save changed requirements while their preview is planning", async () => {
  const requests: { path: string; body: unknown }[] = [];
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    requests.push({ path: String(input), body: JSON.parse(String(init?.body)) });
    return Response.json({ taskId: "task-1" });
  });
  try {
    await using screen = await render(
      <GoalDraftPanel
        projectId="project-1"
        snapshot={{
          taskId: "task-1",
          draft: { goal: "核实预算" },
          goal: "核实预算",
          status: "planning",
          message: "",
          result: null,
          steps: [],
        }}
        onChanged={() => {}}
      />,
    );
    const deliverable = screen.getByRole("textbox", { name: "交付物" });
    await expect.element(deliverable).toBeEnabled();
    await userEvent.fill(deliverable, "只提交一页摘要");
    await userEvent.click(screen.getByRole("button", { name: "保存草稿" }));
    expect(requests).toEqual([
      {
        path: "/api/workbench/projects/project-1/goals/task-1/draft",
        body: { goal: "核实预算", deliverable: "只提交一页摘要" },
      },
    ]);
  } finally {
    fetch.mockRestore();
  }
});

it("names a step's review gate and reviewer in the full plan", async () => {
  await page.viewport(1440, 900);
  await using fixture = await rootGoalUploadBrowser(true);
  window.history.replaceState({}, "", "/");
  // The upload harness serves goals and files only; supply the team's review rule here.
  const harnessFetch = vi.mocked(globalThis.fetch).getMockImplementation()!;
  vi.mocked(globalThis.fetch).mockImplementation(async (input, init) =>
    String(input).endsWith("/organization")
      ? Response.json({
          organization: {
            rootNodeId: "root",
            nodes: [
              {
                id: "leaf",
                name: "leaf",
                taskType: "role",
                reviewRules: [
                  {
                    id: "meter",
                    taskType: "meter-review",
                    reviewerNodeId: "human",
                    required: true,
                  },
                ],
              },
              { id: "human", name: "human", assignee: { kind: "person", personId: "reviewer" } },
            ],
          },
        })
      : harnessFetch(input, init),
  );
  const { taskId } = await (
    await fetch(`/api/workbench/projects/${fixture.project.id}/goals/drafts`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ requestId: "review-gate-draft", goal: "核对电表读数" }),
    })
  ).json();
  await using screen = await render(
    <ProjectChatScope projectId={fixture.project.id}>
      <RootGoalTask project={fixture.project} taskId={taskId} />
    </ProjectChatScope>,
  );
  const draft = screen.getByRole("region", { name: "任务草稿" });
  await userEvent.click(draft.getByRole("button", { name: "生成拆分预览" }));
  await userEvent.click(draft.getByRole("button", { name: "查看完整计划" }));
  const dialog = screen.getByRole("dialog", { name: /完整计划/ });
  await expect.element(dialog.getByText("meter-review（评审人：human）").first()).toBeVisible();
  await userEvent.click(dialog.getByRole("button", { name: "确认并开始执行" }));
  await expect.element(screen.getByText("等待人工评审")).toBeVisible();
  vi.mocked(globalThis.fetch).mockImplementation(harnessFetch);
  window.history.replaceState({}, "", "/");
});
