import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../test/render";
import { ProductApp } from "./ProductApp";
import type { ProductMounts } from "./productMounts";
import type { ProjectActivity } from "../../../../packages/workbench-contracts/src/projectActivity";

const activity: ProjectActivity = {
  tasks: [
    {
      kind: "goal",
      id: "goal-a",
      title: "完成招聘目标",
      status: "completed",
      statusLabel: "已完成",
      hasOpenReview: false,
      pendingReviews: [],
      clarifications: [],
      teamBlocked: false,
      workflow: null,
      plan: { stepCount: 2 },
    },
    {
      kind: "manual",
      id: "manual-a",
      title: "招聘流程",
      status: "launched",
      statusLabel: "执行中",
      hasOpenReview: true,
      pendingReviews: [
        { stepId: "screening", attempt: 1 },
        { stepId: "approval", attempt: 2 },
      ],
      clarifications: [],
      teamBlocked: false,
      workflow: { id: "flow-a", version: "1", name: "招聘流程" },
      plan: { stepCount: 1 },
    },
    {
      // A draft counts as a visible project task; it is not a historical round.
      kind: "goal",
      id: "draft-a",
      title: "薪酬汇总草稿",
      status: "draft",
      statusLabel: "草稿",
      hasOpenReview: false,
      pendingReviews: [],
      clarifications: [],
      teamBlocked: false,
      workflow: null,
      plan: null,
    },
  ],
  workflows: [
    { id: "flow-a", version: "draft", state: "draft", name: "招聘草稿", description: "下一版" },
    { id: "flow-a", version: "1", state: "confirmed", name: "招聘流程", description: "第一版" },
    { id: "flow-a", version: "2", state: "confirmed", name: "招聘流程新版", description: "第二版" },
  ],
};

it("splits exact user todos from team blockers on the project overview", async () => {
  window.history.replaceState({}, "", "/workbench#/projects/project-a");
  using _transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const path = String(input);
    if (path === "/api/workbench/teams")
      return Response.json({ teams: [{ id: "team-a", name: "招聘团队" }] });
    if (path === "/api/workbench/projects/project-a")
      return Response.json({
        id: "project-a",
        name: "招聘项目",
        teamId: "team-a",
        workDirectory: null,
      });
    if (path === "/api/workbench/teams/team-a/organization")
      return Response.json({
        organization: {
          rootNodeId: "lead",
          nodes: [{ id: "lead", name: "招聘负责人", reviewRules: [] }],
        },
      });
    if (path === "/api/workbench/projects/project-a/activity")
      return Response.json({
        tasks: [
          {
            kind: "goal",
            id: "goal-todo",
            title: "补充资料目标",
            status: "running",
            statusLabel: "执行中",
            hasOpenReview: false,
            pendingReviews: [],
            clarifications: [{ stepId: "leaf", attempt: 1 }],
            teamBlocked: false,
            workflow: null,
            plan: { stepCount: 1 },
          },
          {
            kind: "goal",
            id: "goal-blocked",
            title: "团队受阻目标",
            status: "running",
            statusLabel: "执行中",
            hasOpenReview: false,
            pendingReviews: [],
            clarifications: [],
            teamBlocked: true,
            workflow: null,
            plan: { stepCount: 1 },
          },
        ],
        workflows: [],
      });
    throw new Error(`Unexpected request: ${path}`);
  });
  const mounts: ProductMounts = {
    renderGoalTask: ({ destination }) => (
      <main>
        <h1>Goal detail</h1>
        {destination?.section === "step" && <p>{`${destination.stepId}/${destination.attempt}`}</p>}
      </main>
    ),
    renderTask: () => (
      <main>
        <h1>Manual detail</h1>
      </main>
    ),
  };
  await using screen = await render(<ProductApp mounts={mounts} />);
  await expect
    .element(screen.getByRole("link", { name: "团队受阻目标", exact: true }))
    .toBeVisible();
  expect(screen.container.textContent).not.toContain("待我处理 · 2 条");
  const todoLink = screen.getByRole("link", { name: "待我处理 · 1 条" });
  await expect
    .element(todoLink)
    .toHaveAttribute(
      "href",
      "#/projects/project-a/goals/goal-todo?section=step&step=leaf&attempt=1",
    );
  await userEvent.click(todoLink);
  await expect.element(screen.getByText("leaf/1")).toBeVisible();
});

it("the normal project route loads durable activity without workflow controls and routes goal and manual tasks to different mounts on return", async () => {
  window.history.replaceState({}, "", "/workbench#/projects/project-a");
  let multiplePending = true;
  using transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const path = String(input);
    if (path === "/api/workbench/teams")
      return Response.json({ teams: [{ id: "team-a", name: "招聘团队" }] });
    if (path === "/api/workbench/projects/project-a")
      return Response.json({
        id: "project-a",
        name: "招聘项目",
        teamId: "team-a",
        workDirectory: null,
      });
    if (path === "/api/workbench/teams/team-a/organization")
      return Response.json({
        organization: {
          rootNodeId: "lead",
          nodes: [{ id: "lead", name: "招聘负责人", reviewRules: [] }],
        },
      });
    if (path === "/api/workbench/projects/project-a/chat")
      return Response.json({
        version: 1,
        messages: Array.from({ length: 20 }, (_, index) => ({
          id: `message-${index}`,
          projectId: "project-a",
          actorId: "admin",
          actorName: "项目成员",
          taskId: "goal-a",
          kind: "user",
          text: `招聘项目讨论 ${index + 1}`,
          createdAt: "2026-03-03T00:00:00.000Z",
        })),
      });
    if (path === "/api/workbench/projects/project-a/chat?after=0")
      return Response.json({ version: 1, messages: [] });
    if (path === "/api/workbench/projects/project-a/activity")
      return Response.json({
        ...activity,
        tasks: activity.tasks.map((task) => ({
          ...task,
          pendingReviews: multiplePending ? task.pendingReviews : task.pendingReviews.slice(-1),
        })),
      });
    throw new Error(`Unexpected request: ${path}`);
  });
  const mounts: ProductMounts = {
    renderGoalTask: ({ onClose, destination }) => (
      <main>
        <h1>Goal detail</h1>
        {destination?.section === "results" && <p>Goal result destination</p>}
        <button onClick={onClose}>返回项目</button>
      </main>
    ),
    renderTask: ({ onClose, destination }) => (
      <main>
        <h1>Manual detail</h1>
        {destination?.section === "review" && (
          <p>{`${destination.stepId}/${destination.attempt}`}</p>
        )}
        <button onClick={onClose}>返回项目</button>
      </main>
    ),
  };
  await using screen = await render(<ProductApp mounts={mounts} />);
  await expect.element(screen.getByRole("link", { name: /完成招聘目标/ })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "发送给招聘负责人" })).toBeVisible();
  await expect.element(screen.getByText("招聘项目讨论 20", { exact: true })).toBeVisible();
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(1440, 900);
  try {
    const region = (selector: string) =>
      screen.container.querySelector(selector)!.getBoundingClientRect();
    const tasks = region(".product-project-task-card");
    const thread = screen.container.querySelector<HTMLElement>(
      ".product-project-chat > .goal-thread",
    )!;
    const chat = thread.getBoundingClientRect();
    const innerTop = chat.top + thread.clientTop;
    const innerBottom = innerTop + thread.clientHeight;
    expect(chat.left).toBeGreaterThan(tasks.right);
    expect(chat.top).toBeCloseTo(tasks.top, 0);
    expect(region(".goal-thread-header").top).toBeCloseTo(innerTop, 0);
    expect(region(".product-project-chat .product-composer").bottom).toBeCloseTo(innerBottom, 0);
    const history = screen.container.querySelector<HTMLElement>(".project-chat-history")!;
    expect(history.scrollHeight).toBeGreaterThan(history.clientHeight);
    history.scrollTop = 0;
    expect(region(".goal-thread-header").top).toBeCloseTo(innerTop, 0);
    expect(region(".product-project-chat .product-composer").bottom).toBeCloseTo(innerBottom, 0);
    const fontSize = (selector: string) =>
      getComputedStyle(screen.container.querySelector(selector)!).fontSize;
    expect(fontSize(".goal-thread-header h2")).toBe(fontSize(".product-project-task-heading h2"));
    // One toolbar: title and task total on the left, todos and New task on the right.
    const heading = region(".product-project-task-heading");
    const title = region(".product-project-task-heading h2");
    const count = region(".product-project-task-count");
    const status = region(".product-project-task-heading .product-pending");
    const newTask = region(".product-project-new-task");
    expect(count.left).toBeGreaterThan(title.right);
    expect(status.left).toBeGreaterThan(count.right);
    expect(newTask.left).toBeGreaterThan(status.right);
    expect(newTask.right).toBeCloseTo(heading.right, 0);
    expect(count.right).toBeLessThan(status.left);
    // The pending control stays the pill it was before the toolbar move.
    const pendingStyle = getComputedStyle(
      screen.container.querySelector(".product-project-task-heading .product-pending")!,
    );
    expect(pendingStyle.borderRadius).toBe("999px");
    expect(parseFloat(pendingStyle.paddingInlineStart)).toBeGreaterThan(0);
    expect(pendingStyle.fontSize).toBe("13px");
    const field = getComputedStyle(
      screen.container.querySelector(".product-project-chat textarea")!,
    );
    expect(parseFloat(field.marginBlockStart)).toBeGreaterThan(0);
    expect(parseFloat(field.marginBlockEnd)).toBeGreaterThan(0);
    await page.viewport(390, 844);
    expect(region(".product-project-chat").left).toBe(region(".product-project-task-card").left);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
  } finally {
    await page.viewport(viewport.width, viewport.height);
  }
  expect(screen.container.querySelector(".product-route-breadcrumb")?.textContent).toBe(
    "招聘团队 / 招聘项目",
  );
  // Drafts are visible entries in the project task list, so they are counted.
  expect(screen.container.querySelector(".product-project-task-count")?.textContent).toBe(
    "3 个任务",
  );
  expect(
    screen.container.querySelector('a[href="#/projects/project-a/goals/draft-a"]'),
  ).not.toBeNull();
  expect(screen.container.textContent).toContain("草稿");
  expect(
    screen.container.querySelector('a[href="#/projects/project-a/goals/goal-a"]'),
  ).not.toBeNull();
  expect(
    screen.container.querySelector('a[href="#/projects/project-a/tasks/manual-a"]'),
  ).not.toBeNull();
  expect(screen.container.textContent).toContain("已锁定执行计划 · 2 步");
  expect(screen.container.querySelectorAll('a[href*="/workflows/"]')).toHaveLength(0);
  expect(screen.container.textContent).not.toContain("任务工作流");
  await userEvent.click(screen.getByRole("button", { name: "3 个任务" }));
  expect(document.activeElement?.getAttribute("aria-label")).toBe("项目任务");
  const row = (title: string) => screen.getByRole("listitem").filter({ hasText: title });
  await expect
    .element(row("招聘流程").getByRole("link", { name: /处理评审/ }))
    .toHaveAttribute("href", "#/projects/project-a/tasks/manual-a?section=review");
  await expect
    .element(row("完成招聘目标").getByRole("link", { name: /查看结果/ }))
    .toHaveAttribute("href", "#/projects/project-a/goals/goal-a?section=results");
  expect(screen.container.querySelectorAll('a[href*="/workflows/goal-a/"]')).toHaveLength(0);
  await userEvent.click(screen.getByRole("button", { name: "待我处理 · 2 条" }));
  const pending = screen.getByRole("list", { name: "待我处理 · 2 条" });
  await expect.element(pending).toHaveFocus();
  await expect.element(pending.getByRole("link", { name: /screening/ })).toBeVisible();
  await userEvent.click(pending.getByRole("link", { name: /approval/ }));
  await expect.element(screen.getByText("approval/2")).toBeVisible();
  multiplePending = false;
  await userEvent.click(screen.getByRole("button", { name: "返回项目" }));
  await expect
    .element(screen.getByRole("link", { name: "待我处理 · 1 条" }))
    .toHaveAttribute(
      "href",
      "#/projects/project-a/tasks/manual-a?section=review&step=approval&attempt=2",
    );
  await userEvent.click(row("完成招聘目标").getByRole("link", { name: /查看结果/ }));
  await expect.element(screen.getByText("Goal result destination")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "返回项目" }));
  await userEvent.click(screen.getByRole("link", { name: /招聘流程 执行中/ }));
  await expect.element(screen.getByRole("heading", { name: "Manual detail" })).toBeVisible();
  expect(screen.container.querySelector(".product-route-breadcrumb")?.textContent).toBe(
    "招聘项目 / 具体任务",
  );
  await userEvent.click(screen.getByRole("button", { name: "返回项目" }));
  await expect.element(screen.getByRole("link", { name: /招聘流程 执行中/ })).toHaveFocus();
  expect(
    transport.mock.calls.filter(([path]) => path === "/api/workbench/projects/project-a/activity"),
  ).toHaveLength(4);
});

it("shares one New task eligibility and in-flight latch across the toolbar and project chat", async () => {
  const project = {
    id: "project-a",
    name: "招聘项目",
    teamId: "team-a",
    workDirectory: null,
  };
  const draftWrites: { requestId: string }[] = [];
  let settle: (() => void) | undefined;
  using _transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = String(input);
    if (init?.method === "POST" && path === "/api/workbench/projects/project-a/goals/drafts") {
      draftWrites.push(JSON.parse(String(init.body)) as { requestId: string });
      await new Promise<void>((resolve) => {
        settle = resolve;
      });
      throw new Error("草稿存储暂不可用");
    }
    if (path === "/api/workbench/teams")
      return Response.json({ teams: [{ id: "team-a", name: "招聘团队" }] });
    if (path === "/api/workbench/projects/project-a") return Response.json(project);
    if (path === "/api/workbench/projects/project-a/chat")
      return Response.json({ version: 1, messages: [] });
    if (path === "/api/workbench/projects/project-a/chat?after=0")
      return Response.json({ version: 1, messages: [] });
    if (path === "/api/workbench/projects/project-a/activity")
      return Response.json({ tasks: [], workflows: [] });
    if (path === "/api/workbench/summary")
      return Response.json({ teams: 1, projects: 1, tasks: 0 });
    throw new Error(`Unexpected request: ${path}`);
  });
  window.history.replaceState({}, "", "/workbench#/projects/project-a");
  await using screen = await render(
    <ProductApp mounts={{ renderGoalTask: () => <main>Goal detail</main> }} />,
  );
  const toolbar = () =>
    screen.getByRole("region", { name: "项目任务" }).getByRole("button", { name: "新建任务" });
  const chat = () =>
    screen.getByRole("region", { name: "项目群聊" }).getByRole("button", { name: "新建任务" });
  await expect.element(toolbar()).toBeEnabled();
  await expect.element(chat()).toBeEnabled();
  await userEvent.click(toolbar());
  await expect.poll(() => draftWrites).toHaveLength(1);
  // While one creation is in flight, both entries are disabled: no second draft.
  await expect.element(toolbar()).toBeDisabled();
  await expect.element(chat()).toBeDisabled();
  ((await chat().element()) as HTMLElement).click();
  expect(draftWrites).toHaveLength(1);
  // The failure settles the latch, so a deliberate retry is possible again.
  settle!();
  await expect.element(screen.getByRole("alert")).toBeVisible();
  await expect.element(toolbar()).toBeEnabled();
  await expect.element(chat()).toBeEnabled();
  await userEvent.click(toolbar());
  await expect.poll(() => draftWrites).toHaveLength(2);
  settle!();
  expect(new Set(draftWrites.map(({ requestId }) => requestId)).size).toBe(2);
  window.history.replaceState({}, "", "/workbench");
});

it("disables both New task entries for a project without a team", async () => {
  using _transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const path = String(input);
    if (path === "/api/workbench/teams") return Response.json({ teams: [] });
    if (path === "/api/workbench/projects/project-loose")
      return Response.json({
        id: "project-loose",
        name: "未分配项目",
        teamId: null,
        workDirectory: null,
      });
    if (path === "/api/workbench/projects/project-loose/chat")
      return Response.json({ version: 1, messages: [] });
    if (path === "/api/workbench/projects/project-loose/chat?after=0")
      return Response.json({ version: 1, messages: [] });
    if (path === "/api/workbench/projects/project-loose/activity")
      return Response.json({ tasks: [], workflows: [] });
    if (path === "/api/workbench/summary")
      return Response.json({ teams: 0, projects: 1, tasks: 0 });
    throw new Error(`Unexpected request: ${path}`);
  });
  window.history.replaceState({}, "", "/workbench#/projects/project-loose");
  await using screen = await render(<ProductApp />);
  await expect
    .element(
      screen.getByRole("region", { name: "项目任务" }).getByRole("button", { name: "新建任务" }),
    )
    .toBeDisabled();
  await expect
    .element(
      screen.getByRole("region", { name: "项目群聊" }).getByRole("button", { name: "新建任务" }),
    )
    .toBeDisabled();
  window.history.replaceState({}, "", "/workbench");
});
