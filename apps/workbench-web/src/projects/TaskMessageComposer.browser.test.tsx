import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { rootGoalUploadBrowser } from "../../test/rootGoalUploadBrowser";
import { ProjectChatScope } from "./ProjectChat";
import { ProjectDetail } from "./ProjectDetail";
import { parseProductRoute } from "./productRoutes";
import type { Project } from "./productClient";
import { rootGoalClient } from "./rootGoalClient";
import { RootGoalTask } from "./RootGoalTask";

/**
 * The task's single input box, driven through the real Workbench HTTP boundary:
 * a real SQLite working set, the real authentication cookie and the controlled
 * provider harness. Nothing here touches a live workspace or installation.
 */
async function startGoal(project: Project) {
  let created: string;
  {
    await using screen = await render(
      <ProjectChatScope projectId={project.id}>
        <ProjectDetail
          projectId={project.id}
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
    created = route.taskId;
  }
  {
    await using screen = await render(
      <ProjectChatScope projectId={project.id}>
        <RootGoalTask project={project} taskId={created} />
      </ProjectChatScope>,
    );
    const draft = screen.getByRole("region", { name: "任务草稿" });
    await userEvent.fill(draft.getByRole("textbox", { name: "目标", exact: true }), "核实预算");
    await userEvent.fill(draft.getByRole("textbox", { name: "交付物" }), "一页摘要");
    await userEvent.click(draft.getByRole("button", { name: "生成拆分预览" }));
    await expect
      .element(draft.getByRole("list", { name: "拆分预览" }).getByText("leaf", { exact: true }))
      .toBeVisible();
    await userEvent.click(draft.getByRole("button", { name: "查看完整计划" }));
    const plan = screen.getByRole("dialog", { name: /完整计划/ });
    await userEvent.click(plan.getByRole("button", { name: "确认并开始执行" }));
    await expect.element(screen.getByRole("link", { name: "预览结果" })).toBeVisible();
  }
  return created;
}

/** Records what this surface puts on the wire, without changing what it sends. */
function recordPosts() {
  const posts: { url: string; body: string }[] = [];
  const transport = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (init?.method === "POST" && typeof init.body === "string")
      posts.push({ url, body: init.body });
    return transport(input, init);
  }) as typeof fetch;
  return { posts, restore: () => void (globalThis.fetch = transport) };
}

it("sends an unaddressed question to the root role, and an input method cannot send it", async () => {
  await page.viewport(1440, 900);
  await using fixture = await rootGoalUploadBrowser();
  window.history.replaceState({}, "", "/");
  const created = await startGoal(fixture.project);

  await using screen = await render(
    <ProjectChatScope projectId={fixture.project.id}>
      <RootGoalTask project={fixture.project} taskId={created} />
    </ProjectChatScope>,
  );
  const box = screen.getByRole("textbox", { name: "发给root", exact: true });
  const composerText = () =>
    screen.container.querySelector(".task-message-composer")?.textContent ?? "";
  await expect.element(box).toBeVisible();
  // One message area, addressed to the real root role, in task scope.
  await expect.poll(composerText, { timeout: 10_000 }).toContain("收件：root");
  await expect.poll(composerText, { timeout: 10_000 }).toContain("范围：普通问答");

  const wire = recordPosts();
  try {
    await userEvent.type(box, "预算核对到哪一步了");
    const bytesBefore = (await fixture.readAgentBytes()).length;
    await box
      .element()
      .dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true }),
      );
    expect((await fixture.readAgentBytes()).length).toBe(bytesBefore);
    expect(wire.posts).toEqual([]);

    await userEvent.keyboard("{Enter}");
    await expect
      .poll(
        () => wire.posts.map((request) => new URL(request.url, window.location.href).pathname),
        {
          timeout: 10_000,
        },
      )
      .toContain(`/api/workbench/projects/${fixture.project.id}/goals/${created}/messages`);
    expect(JSON.parse(wire.posts[0]!.body)).toMatchObject({ text: "预算核对到哪一步了" });
  } finally {
    wire.restore();
  }

  // A narrow screen keeps the same single input and its marks reachable.
  await page.viewport(390, 780);
  await expect.element(box).toBeVisible();
  window.history.replaceState({}, "", "/");
});

it("targets exactly one step of this run from the same input box", async () => {
  await page.viewport(1440, 900);
  await using fixture = await rootGoalUploadBrowser();
  window.history.replaceState({}, "", "/");
  const created = await startGoal(fixture.project);
  const read = () => rootGoalClient.read(fixture.project.id, created, new AbortController().signal);
  const before = await read();
  const step = before.steps[0]!;

  await using screen = await render(
    <ProjectChatScope projectId={fixture.project.id}>
      <RootGoalTask project={fixture.project} taskId={created} />
    </ProjectChatScope>,
  );
  const box = screen.getByRole("textbox", { name: "发给root", exact: true });
  const composerText = () =>
    screen.container.querySelector(".task-message-composer")?.textContent ?? "";
  await expect.element(box).toBeVisible();

  const wire = recordPosts();
  try {
    // `/` offers only the steps of this run.
    await userEvent.type(box, "/");
    await expect
      .element(screen.getByRole("option", { name: String(step.title ?? step.name ?? step.id) }))
      .toBeVisible();
    await userEvent.keyboard("{Enter}");
    // Then exactly the actions that step accepts, with the step's current attempt.
    await expect.element(screen.getByRole("option", { name: "重做" })).toBeVisible();
    await userEvent.keyboard("{Enter}");
    await expect.poll(composerText, { timeout: 10_000 }).toContain("第 1 次");
    await userEvent.type(box, "只把这步重做一次");
    await userEvent.keyboard("{Enter}");

    await expect
      .poll(
        () => wire.posts.map((request) => new URL(request.url, window.location.href).pathname),
        {
          timeout: 10_000,
        },
      )
      .toContain(`/api/workbench/projects/${fixture.project.id}/goals/${created}/adjustments`);
    expect(JSON.parse(wire.posts[0]!.body)).toMatchObject({
      action: "redo",
      stepId: step.id,
      attempt: step.attempt,
      nodeId: step.nodeId,
      planVersionId: before.execution?.workflowVersionId,
      text: "只把这步重做一次",
    });
  } finally {
    wire.restore();
  }

  // A tampered attempt gets no execution over the real HTTP boundary.
  await expect(
    rootGoalClient.adjust(fixture.project.id, created, {
      requestId: "tampered-attempt",
      action: "redo",
      stepId: String(step.id),
      attempt: Number(step.attempt) + 99,
      nodeId: String(step.nodeId),
      planVersionId: String(before.execution?.workflowVersionId),
      text: "tampered",
    }),
  ).rejects.toThrow();

  // Every other branch keeps its status and attempt.
  const after = await read();
  expect(
    after.steps.map((entry) => ({
      id: entry.id,
      attempt: entry.attempt,
      status: entry.status,
    })),
  ).toEqual(
    before.steps.map((entry) => ({
      id: entry.id,
      attempt: entry.attempt,
      status: entry.status,
    })),
  );
  window.history.replaceState({}, "", "/");
});

it("keeps a message attachment out of the task materials while the root role reads it", async () => {
  await page.viewport(1440, 900);
  await using fixture = await rootGoalUploadBrowser();
  window.history.replaceState({}, "", "/");
  const created = await startGoal(fixture.project);
  const read = () => rootGoalClient.read(fixture.project.id, created, new AbortController().signal);
  expect((await read()).materialIds ?? []).toEqual([]);

  await using screen = await render(
    <ProjectChatScope projectId={fixture.project.id}>
      <RootGoalTask project={fixture.project} taskId={created} />
    </ProjectChatScope>,
  );
  const box = screen.getByRole("textbox", { name: "发给root", exact: true });
  await expect.element(box).toBeVisible();
  const bytesText = "仅本条消息的附件";
  await userEvent.upload(
    screen.getByLabelText("补充材料（可选）"),
    new File([new TextEncoder().encode(bytesText)], "追补.txt", { type: "text/plain" }),
  );
  await expect.element(screen.getByText("已附上", { exact: true })).toBeVisible();

  const before = (await fixture.readAgentBytes()).length;
  await userEvent.type(box, "请读这份追补");
  await userEvent.keyboard("{Enter}");
  await expect
    .poll(async () => (await fixture.readAgentBytes()).length, { timeout: 10_000 })
    .toBeGreaterThan(before);
  const delivered = (await fixture.readAgentBytes()).slice(before);
  expect(delivered.some((delivery) => delivery.bytes.includes(bytesText))).toBe(true);

  // The file was read for this turn only; the task's shared material list stays empty.
  expect((await read()).materialIds ?? []).toEqual([]);
  window.history.replaceState({}, "", "/");
});

it("keeps a task-scope and a step-scope draft apart without remounting the task", async () => {
  await page.viewport(1440, 900);
  await using fixture = await rootGoalUploadBrowser();
  window.history.replaceState({}, "", "/");
  const created = await startGoal(fixture.project);
  const step = (
    await rootGoalClient.read(fixture.project.id, created, new AbortController().signal)
  ).steps[0]!;
  const view = (destination?: { section: "step"; stepId: string; attempt: number }) => (
    <ProjectChatScope projectId={fixture.project.id}>
      <RootGoalTask
        project={fixture.project}
        taskId={created}
        {...(destination && { destination })}
      />
    </ProjectChatScope>
  );

  await using screen = await render(view());
  const box = screen.getByRole("textbox", { name: "发给root", exact: true });
  await expect.element(box).toBeVisible();
  await userEvent.type(box, "任务范围草稿");

  // Opening a step changes the scope key; the task draft must not leak into it.
  await screen.rerender(
    view({ section: "step", stepId: String(step.id), attempt: Number(step.attempt) }),
  );
  await expect
    .element(screen.getByRole("textbox", { name: "发给root", exact: true }))
    .toHaveValue("");
  await userEvent.type(
    screen.getByRole("textbox", { name: "发给root", exact: true }),
    "步骤范围草稿",
  );

  // Returning restores the original task-scope draft.
  await screen.rerender(view());
  await expect
    .element(screen.getByRole("textbox", { name: "发给root", exact: true }))
    .toHaveValue("任务范围草稿");
  window.history.replaceState({}, "", "/");
});
