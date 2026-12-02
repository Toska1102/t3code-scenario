import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../test/render";
import type { ProjectActivity } from "../../../../packages/workbench-contracts/src/projectActivity";
import { ProductApp } from "./ProductApp";

it("deletes from the owning lists, keeps other tasks visible, and retries an active-execution conflict", async () => {
  window.history.replaceState({}, "", "/workbench#/");
  let team = { id: "team-a", name: "研发团队" } as { id: string; name: string } | undefined;
  let projectExists = true;
  let tasks: ProjectActivity["tasks"] = [
    {
      kind: "goal",
      id: "goal-a",
      title: "直接目标",
      status: "completed",
      statusLabel: "已完成",
      hasOpenReview: false,
      pendingReviews: [],
      clarifications: [],
      teamBlocked: false,
      workflow: null,
      plan: null,
    },
    {
      kind: "manual",
      id: "manual-a",
      title: "历史任务",
      status: "completed",
      statusLabel: "已完成",
      hasOpenReview: false,
      pendingReviews: [],
      clarifications: [],
      teamBlocked: false,
      workflow: null,
      plan: null,
    },
  ];
  const firstGoalDelete = Promise.withResolvers<Response>();
  let goalAttempts = 0;
  const deleted = () => new Response(null, { status: 204 });
  using _transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = String(input).replace(/^\/api\/workbench/, "");
    if (init?.method === "DELETE") {
      switch (path) {
        case "/teams/team-a":
          team = undefined;
          return deleted();
        case "/projects/project-a/goals/goal-a":
          if (++goalAttempts === 1) return firstGoalDelete.promise;
          tasks = tasks.filter(({ id }) => id !== "goal-a");
          return deleted();
        case "/projects/project-a/tasks/manual-a":
          tasks = tasks.filter(({ id }) => id !== "manual-a");
          return deleted();
        case "/projects/project-a":
          projectExists = false;
          return deleted();
      }
    }
    const project = {
      id: "project-a",
      name: "研发项目",
      teamId: team?.id ?? null,
      workDirectory: "/workspace/research",
      taskCount: tasks.length,
      workflowCount: 0,
    };
    switch (path) {
      case "/teams":
        return Response.json({ teams: team ? [team] : [] });
      case "/projects":
      case "/projects?unassigned=true":
        return Response.json({ projects: projectExists ? [project] : [] });
      case "/projects/project-a":
        return Response.json(project);
      case "/projects/project-a/activity":
        return Response.json({ tasks, workflows: [] });
      case "/summary":
        return Response.json({
          teams: team ? 1 : 0,
          projects: projectExists ? 1 : 0,
          tasks: tasks.length,
        });
      case "/workflow-runtime":
        return Response.json({ workflowsEnabled: true });
    }
    throw new Error(`Unexpected HTTP request ${init?.method ?? "GET"} ${path}`);
  });
  await using screen = await render(<ProductApp />);
  const dialog = screen.getByRole("dialog");
  const confirm = () => userEvent.click(dialog.getByRole("button", { name: "删除", exact: true }));
  const teamTrigger = screen.getByRole("button", { name: "删除团队「研发团队」？" });

  await userEvent.click(teamTrigger);
  await expect.element(dialog.getByRole("button", { name: "取消" })).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(teamTrigger).toHaveFocus();
  await userEvent.click(teamTrigger);
  await expect.element(dialog).toHaveAccessibleDescription(/未分配团队的项目列表.*工作区文件/);
  await confirm();
  await expect.element(screen.getByRole("heading", { name: "未分配团队的项目" })).toBeVisible();
  await expect.element(screen.getByRole("heading", { name: "研发团队" })).not.toBeInTheDocument();
  await expect.element(screen.getByRole("heading", { name: "团队总览" })).toHaveFocus();
  await userEvent.click(screen.getByRole("link", { name: "研发项目" }));

  await userEvent.click(screen.getByRole("button", { name: "删除任务「直接目标」？" }));
  await confirm();
  const pending = dialog.getByRole("button", { name: "删除中…" });
  await expect.element(pending).toHaveAttribute("aria-disabled", "true");
  (pending.element() as HTMLButtonElement).click();
  await userEvent.keyboard("{Escape}");
  await expect.element(dialog).toBeVisible();
  expect(goalAttempts).toBe(1);
  firstGoalDelete.resolve(
    Response.json(
      { error: { code: "active_execution", message: "任务仍在执行" } },
      { status: 409 },
    ),
  );
  await expect.element(dialog.getByRole("alert")).toHaveTextContent("任务仍在执行");
  await confirm();

  const list = screen.getByRole("region", { name: "项目任务" });
  await expect.element(list.getByRole("link", { name: /历史任务/ })).toBeVisible();
  await expect.element(list.getByRole("link", { name: /直接目标/ })).not.toBeInTheDocument();
  await expect.element(list).toHaveFocus();
  await userEvent.click(list.getByRole("button", { name: "删除任务「历史任务」？" }));
  await confirm();
  await expect.element(list.getByText("暂无项目任务。")).toBeVisible();

  await userEvent.click(screen.getByRole("link", { name: "返回项目列表" }));
  expect(window.location.hash).toBe("#/projects?unassigned=true");
  await userEvent.click(screen.getByRole("button", { name: "删除项目「研发项目」？" }));
  await confirm();
  await expect.element(screen.getByText(/暂无项目。点击/)).toBeVisible();
  await expect.element(screen.getByRole("link", { name: "研发项目" })).not.toBeInTheDocument();
});
