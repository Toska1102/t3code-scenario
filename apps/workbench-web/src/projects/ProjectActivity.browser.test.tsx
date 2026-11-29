import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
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
      statusLabel: "已完成",
      needsReview: false,
      workflow: null,
      plan: { stepCount: 2 },
    },
    {
      kind: "manual",
      id: "manual-a",
      title: "招聘流程",
      statusLabel: "执行中",
      needsReview: true,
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

it("the normal project route loads durable activity, counts workflows once and routes goal and manual tasks to different mounts on return", async () => {
  window.history.replaceState({}, "", "/workbench#/projects/project-a");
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
    if (path === "/api/workbench/projects/project-a/activity") return Response.json(activity);
    throw new Error(`Unexpected request: ${path}`);
  });
  const mounts: ProductMounts = {
    renderGoalTask: ({ onClose }) => (
      <main>
        <h1>Goal detail</h1>
        <button onClick={onClose}>返回项目</button>
      </main>
    ),
    renderTask: ({ onClose }) => (
      <main>
        <h1>Manual detail</h1>
        <button onClick={onClose}>返回项目</button>
      </main>
    ),
  };
  await using screen = await render(<ProductApp mounts={mounts} />);
  await expect.element(screen.getByRole("link", { name: /完成招聘目标/ })).toBeVisible();
  expect(screen.container.querySelector(".product-route-breadcrumb")?.textContent).toBe(
    "招聘团队 / 招聘项目",
  );
  expect(screen.container.querySelector(".product-counts")?.textContent).toBe(
    "2 个任务1 个任务工作流",
  );
  expect(
    screen.container.querySelector('a[href="#/projects/project-a/goals/goal-a"]'),
  ).not.toBeNull();
  expect(
    screen.container.querySelector('a[href="#/projects/project-a/tasks/manual-a"]'),
  ).not.toBeNull();
  expect(screen.container.textContent).toContain("已锁定执行计划 · 2 步");
  expect(screen.container.querySelectorAll(".product-workflow-tasks")).toHaveLength(1);
  expect(screen.container.querySelector(".product-workflow-tasks")?.textContent).toContain(
    "调用此流程 · 1 个任务",
  );
  await userEvent.click(screen.getByRole("button", { name: "1 个任务工作流" }));
  expect(document.activeElement?.getAttribute("aria-label")).toBe("任务工作流");
  await userEvent.click(screen.getByRole("button", { name: "2 个任务" }));
  expect(document.activeElement?.getAttribute("aria-label")).toBe("项目任务");
  expect(screen.container.querySelector("a.product-pending")?.getAttribute("href")).toBe(
    "#/projects/project-a/tasks/manual-a?section=review",
  );
  expect(screen.container.querySelector('a.product-task-action[href="#/projects/project-a/goals/goal-a?section=results"]')).not.toBeNull();
  expect(screen.container.querySelectorAll('a[href*="/workflows/goal-a/"]')).toHaveLength(0);
  await userEvent.click(screen.getByRole("link", { name: /完成招聘目标/ }));
  await expect.element(screen.getByRole("heading", { name: "Goal detail" })).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "返回项目" }));
  await expect.element(screen.getByRole("link", { name: /完成招聘目标/ })).toBeVisible();
  await userEvent.click(screen.getByRole("link", { name: /#manual-a 招聘流程 执行中/ }));
  await expect.element(screen.getByRole("heading", { name: "Manual detail" })).toBeVisible();
  expect(screen.container.querySelector(".product-route-breadcrumb")?.textContent).toBe(
    "招聘项目 / 具体任务",
  );
  await userEvent.click(screen.getByRole("button", { name: "返回项目" }));
  await expect.element(screen.getByRole("link", { name: /完成招聘目标/ })).toBeVisible();
  expect(
    transport.mock.calls.filter(([path]) => path === "/api/workbench/projects/project-a/activity"),
  ).toHaveLength(3);
});
