import { afterEach, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { ProductApp } from "./ProductApp";

const project = { id: "project-a", name: "研究项目", teamId: "team-a", workDirectory: null };

afterEach(() => {
  vi.restoreAllMocks();
  window.history.replaceState({}, "", "/");
  sessionStorage.clear();
});

it("submits a project goal once and opens its scoped root conversation and saved result", async () => {
  window.history.replaceState({}, "", "/");
  const writes: { path: string; body: unknown }[] = [];
  let finished = false;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = String(input);
    if (init?.method === "POST") {
      writes.push({ path, body: JSON.parse(String(init.body)) });
      if (path.endsWith("/messages")) {
        finished = true;
        return new Response(null, { status: 204 });
      }
      return Response.json({ taskId: "root-task" });
    }
    if (path.endsWith("/goals/root-task"))
      return Response.json({
        taskId: "root-task",
        goal: "研究招聘方案\n\n补充材料\n预算为十万元",
        status: finished ? "completed" : "waiting_input",
        message: finished ? "已收齐团队意见，正式结论已保存。" : "请补充招聘地区。",
        result: finished ? "正式结论：优先在上海招聘。" : null,
        steps: [
          {
            stepId: "research",
            title: "招聘调研",
            executor: "招聘研究岗",
            status: "succeeded",
            dependsOn: [],
          },
        ],
      });
    if (path === "/api/workbench/projects/project-a") return Response.json(project);
    if (path === "/api/workbench/projects" || path.startsWith("/api/workbench/projects?"))
      return Response.json({ projects: [project] });
    if (path === "/api/workbench/summary")
      return Response.json({ teams: 1, projects: 1, tasks: 0 });
    if (path === "/api/workbench/teams")
      return Response.json({ teams: [{ id: "team-a", name: "研究团队" }] });
    throw new Error(`Unexpected request ${path}`);
  });
  await using screen = await render(<ProductApp />);
  await userEvent.click(screen.getByRole("link", { name: "查看项目 →" }));
  await userEvent.click(screen.getByRole("link", { name: "研究项目", exact: true }));
  await expect
    .element(screen.getByRole("heading", { name: "项目助手", exact: true }))
    .toBeVisible();
  await userEvent.fill(screen.getByRole("textbox", { name: "目标", exact: true }), "研究招聘方案");
  await userEvent.fill(screen.getByRole("textbox", { name: "补充材料（可选）" }), "预算为十万元");
  await userEvent.click(screen.getByRole("button", { name: "交给根节点" }));
  await expect.element(screen.getByRole("heading", { name: "根节点会话" })).toBeVisible();
  expect(window.location.hash).toBe("#/projects/project-a/tasks/root-task");
  await expect.element(screen.getByText("请补充招聘地区。", { exact: true })).toBeVisible();
  await expect.element(screen.getByRole("region", { name: "子任务进度（只读）" })).toBeVisible();
  expect(screen.container.querySelector('[aria-label="子任务进度（只读）"] textarea')).toBeNull();
  await userEvent.fill(screen.getByRole("textbox", { name: "发给根节点" }), "上海");
  await userEvent.click(screen.getByRole("button", { name: "发送给根节点" }));
  await expect
    .element(screen.getByText("正式结论：优先在上海招聘。", { exact: true }))
    .toBeVisible();
  await userEvent.click(screen.getByRole("link", { name: "打开正式交付物" }));
  await expect.element(screen.getByRole("dialog", { name: "正式交付物" })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(screen.getByRole("dialog", { name: "正式交付物" })).not.toBeInTheDocument();
  expect(writes).toEqual([
    {
      path: "/api/workbench/projects/project-a/goals",
      body: { goal: "研究招聘方案\n\n补充材料\n预算为十万元", requestId: expect.any(String) },
    },
    {
      path: "/api/workbench/projects/project-a/goals/root-task/messages",
      body: { text: "上海", requestId: expect.any(String) },
    },
  ]);
});

it("recovers a task read and retries a failed root message without changing its request or exposing leaf chat", async () => {
  window.history.replaceState({}, "", "/#/projects/project-a/tasks/recover-task");
  let reads = 0;
  const sends: unknown[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = String(input);
    if (init?.method === "POST") {
      expect(path).toBe("/api/workbench/projects/project-a/goals/recover-task/messages");
      sends.push(JSON.parse(String(init.body)));
      if (sends.length === 1)
        return Response.json({ error: { message: "网络暂不可用" } }, { status: 503 });
      return new Response(null, { status: 204 });
    }
    if (path.endsWith("/goals/recover-task")) {
      reads += 1;
      if (reads === 1)
        return Response.json({ error: { message: "任务读取中断" } }, { status: 503 });
      return Response.json({
        taskId: "recover-task",
        goal: "恢复当前任务",
        status: "failed",
        message: "研究分支失败，请补充数据后向根节点请求恢复。",
        result: null,
        steps: [{ stepId: "leaf", title: "研究分支", status: "failed" }],
      });
    }
    return Response.json(project);
  });
  await using screen = await render(<ProductApp />);
  await expect.element(screen.getByText("任务读取中断", { exact: true })).toBeVisible();
  expect(screen.container.querySelector("textarea")).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "重新读取任务" }));
  await expect.element(screen.getByRole("heading", { name: "根节点会话" })).toBeVisible();
  await userEvent.fill(
    screen.getByRole("textbox", { name: "发给根节点" }),
    "补充数据，请复用已完成分支恢复任务",
  );
  await userEvent.click(screen.getByRole("button", { name: "发送给根节点" }));
  await expect.element(screen.getByText("网络暂不可用", { exact: true })).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "重试原提交" }));
  await expect.element(screen.getByRole("textbox", { name: "发给根节点" })).toHaveValue("");
  expect(sends).toHaveLength(2);
  expect(sends[0]).toEqual(sends[1]);
  expect(sends[0]).toEqual({
    text: "补充数据，请复用已完成分支恢复任务",
    requestId: expect.any(String),
  });
  expect(screen.container.querySelector('[aria-label="子任务进度（只读）"] textarea')).toBeNull();
});
