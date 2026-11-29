import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { ProductApp } from "./ProductApp";

it("opens step history from the real project task entry and retries AgentTrail without losing history or output", async () => {
  window.history.replaceState({}, "", "/workbench#/projects/project-a");
  const reads: string[] = [];
  let activityAttempts = 0;
  using _transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input), window.location.origin);
    const path = url.pathname;
    if (path.includes("/steps/"))
      expect(url.searchParams.get("expectedAttempt")).toBe(path.includes("/research/") ? "2" : "1");
    expect(init?.method ?? "GET").toBe("GET");
    reads.push(path);
    const base = "/api/workbench/projects/project-a";
    if (path === base)
      return Response.json({
        id: "project-a",
        name: "研究项目",
        teamId: null,
        workDirectory: null,
      });
    if (path === "/api/workbench/teams") return Response.json({ teams: [] });
    if (path === `${base}/activity`)
      return Response.json({
        tasks: [
          {
            kind: "goal",
            id: "goal-history",
            title: "验证历史的目标",
            statusLabel: "已完成",
            needsReview: false,
            workflow: null,
            plan: { stepCount: 2 },
          },
        ],
        workflows: [],
      });
    if (path === `${base}/goals/goal-history`)
      return Response.json({
        taskId: "goal-history",
        goal: "验证历史的目标",
        status: "completed",
        message: "已完成",
        result: { id: "result-1", text: "正式结果仍可查看" },
        steps: [
          {
            id: "research",
            nodeId: "研究岗",
            status: "succeeded",
            attempt: 2,
            input: "核实来源",
            output: "研究产出仍可查看",
            dependsOn: [],
          },
          {
            id: "write",
            nodeId: "写作岗",
            status: "succeeded",
            attempt: 1,
            input: "整理报告",
            output: "写作产出",
            dependsOn: ["research"],
          },
        ],
      });
    if (path.includes("/steps/research/messages")) {
      expect(init?.credentials).toBe("same-origin");
      return Response.json({
        messages: [
          {
            id: "research-message",
            role: "assistant",
            text: "历史来源与核实过程",
            status: "sent",
            textTruncated: true,
          },
        ],
        nextCursor: null,
      });
    }
    if (path.endsWith("/steps/research/activity")) {
      activityAttempts += 1;
      return activityAttempts === 1
        ? Response.json({ error: { message: "AgentTrail 连接中断" } }, { status: 503 })
        : Response.json({
            stepId: "research",
            attempt: 2,
            agentTrail: { available: false, reason: "AgentTrail 未连接；内部线程记录仍可查看。" },
            activities: [
              {
                id: "run-research",
                kind: "step",
                title: "研究运行记录",
                time: "时间未记录",
                actor: "T3",
                stepId: "research",
              },
            ],
          });
    }
    if (path.endsWith("/steps/write/messages"))
      return Response.json({
        messages: [
          { id: "write-message", role: "assistant", text: "写作内部记录", status: "sent" },
        ],
        nextCursor: null,
      });
    if (path.endsWith("/steps/write/activity"))
      return Response.json({
        stepId: "write",
        attempt: 1,
        agentTrail: { available: false, reason: "AgentTrail 未连接" },
        activities: [],
      });
    if (path.endsWith("/review"))
      return Response.json({ error: { message: "无评审" } }, { status: 404 });
    throw new Error(`Unexpected request: ${path}`);
  });
  await using screen = await render(<ProductApp />);
  await expect.element(screen.getByRole("link", { name: /验证历史的目标/ })).toBeVisible();
  await userEvent.click(screen.getByRole("link", { name: /验证历史的目标/ }));
  await expect.element(screen.getByRole("heading", { name: "任务详情 · 研究项目" })).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "查看子任务 1" }));
  const detail = screen.getByRole("region", { name: "子任务 1 · 第 2 次尝试" });
  await expect.element(detail.getByText("历史来源与核实过程", { exact: true })).toBeVisible();
  await expect.element(detail.getByText("记录已截断", { exact: true })).toBeVisible();
  await expect.element(detail.getByText("AgentTrail 连接中断", { exact: true })).toBeVisible();
  await expect.element(detail.getByText("研究产出仍可查看", { exact: true })).toBeVisible();
  expect(
    (await detail.element()).querySelector("textarea, input, [contenteditable=true]"),
  ).toBeNull();
  const historyReads = reads.filter((path) => path.includes("/steps/research/messages")).length;
  await userEvent.click(detail.getByRole("button", { name: "重试 AgentTrail" }));
  await expect.element(detail.getByRole("button", { name: "研究运行记录" })).toBeVisible();
  await expect.element(detail.getByText("历史来源与核实过程", { exact: true })).toBeVisible();
  expect(reads.filter((path) => path.includes("/steps/research/messages"))).toHaveLength(
    historyReads,
  );
  expect(activityAttempts).toBe(2);
  await userEvent.click(detail.getByRole("button", { name: "研究运行记录" }));
  await expect
    .element(screen.getByRole("button", { name: "查看子任务 1" }))
    .toHaveAttribute("aria-pressed", "true");
  await userEvent.click(screen.getByRole("button", { name: "查看子任务 2" }));
  const writing = screen.getByRole("region", { name: "子任务 2 · 第 1 次尝试" });
  await expect.element(writing.getByText("写作内部记录", { exact: true })).toBeVisible();
  expect((await writing.element()).textContent).not.toContain("历史来源与核实过程");
  await userEvent.click(screen.getByRole("button", { name: "返回任务总览" }));
  await expect
    .element(screen.getByRole("region", { name: "子任务 2 · 第 1 次尝试" }))
    .not.toBeInTheDocument();
  await expect
    .element(
      screen
        .getByRole("region", { name: "任务结果" })
        .getByText("正式结果仍可查看", { exact: true }),
    )
    .toBeVisible();
  window.history.replaceState({}, "", "/");
});
