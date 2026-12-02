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
  await expect.element(screen.getByRole("button", { name: "交给招聘负责人" })).toBeVisible();
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(1440, 900);
  try {
    const region = (selector: string) =>
      screen.container.querySelector(selector)!.getBoundingClientRect();
    const tasks = region(".product-project-task-card");
    const assistant = region(".product-composer");
    expect(assistant.left).toBeGreaterThan(tasks.right);
    expect(assistant.top).toBe(tasks.top);
    await page.viewport(390, 844);
    expect(region(".product-composer").left).toBe(region(".product-project-task-card").left);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
  } finally {
    await page.viewport(viewport.width, viewport.height);
  }
  expect(screen.container.querySelector(".product-route-breadcrumb")?.textContent).toBe(
    "招聘团队 / 招聘项目",
  );
  expect(screen.container.querySelector(".product-counts")?.textContent).toBe("2 个任务");
  expect(
    screen.container.querySelector('a[href="#/projects/project-a/goals/goal-a"]'),
  ).not.toBeNull();
  expect(
    screen.container.querySelector('a[href="#/projects/project-a/tasks/manual-a"]'),
  ).not.toBeNull();
  expect(screen.container.textContent).toContain("已锁定执行计划 · 2 步");
  expect(screen.container.querySelectorAll('a[href*="/workflows/"]')).toHaveLength(0);
  expect(screen.container.textContent).not.toContain("任务工作流");
  await userEvent.click(screen.getByRole("button", { name: "2 个任务" }));
  expect(document.activeElement?.getAttribute("aria-label")).toBe("项目任务");
  await expect
    .element(screen.getByRole("link", { name: /处理评审/ }))
    .toHaveAttribute("href", "#/projects/project-a/tasks/manual-a?section=review");
  await expect
    .element(screen.getByRole("link", { name: /查看结果/ }))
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
  await userEvent.click(screen.getByRole("link", { name: /查看结果/ }));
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
