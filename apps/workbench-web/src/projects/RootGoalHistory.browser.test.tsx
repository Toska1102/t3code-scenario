import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { ProductApp } from "./ProductApp";

it("opens selectable step history from the real project task entry", async () => {
  window.history.replaceState({}, "", "/workbench#/projects/project-a");
  using _transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = String(input);
    expect(init?.method ?? "GET").toBe("GET");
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
            status: "completed",
            statusLabel: "已完成",
            hasOpenReview: false,
            pendingReviews: [],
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
        detail: {
          taskId: "goal-history",
          title: "验证历史的目标",
          status: "done",
          workflowVersion: "goal-plan/fixture",
          planOrigin: "goal",
          completedSteps: 3,
          totalSteps: 3,
          agentTrail: { available: false },
          graph: {
            steps: [
              {
                id: "research",
                title: "子任务 1",
                agentName: "研究岗",
                kind: "execution",
                status: "done",
              },
              {
                id: "review/research/approval",
                title: "故事线放行",
                agentName: "合伙人",
                kind: "humanReview",
                status: "done",
              },
              {
                id: "write",
                title: "子任务 2",
                agentName: "写作岗",
                kind: "execution",
                status: "done",
              },
            ],
            edges: [
              { from: "research", to: "review/research/approval" },
              { from: "review/research/approval", to: "write" },
            ],
          },
          activities: [],
          conversations: [
            {
              scope: { taskId: "goal-history", kind: "project-assistant", stepId: null },
              label: "根节点会话",
            },
          ],
        },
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
          { id: "execution-input", role: "user", text: "完整执行输入", status: "sent" },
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
    if (path.includes("/steps/research/activity"))
      return Response.json({
        stepId: "research",
        attempt: 2,
        agentTrail: { available: false, reason: "AgentTrail 未连接" },
        activities: [],
      });
    if (path.endsWith("/review"))
      return Response.json({ error: { message: "无评审" } }, { status: 404 });
    throw new Error(`Unexpected request: ${path}`);
  });
  await using screen = await render(<ProductApp />);
  await userEvent.click(screen.getByRole("link", { name: /查看结果/ }));
  await expect.element(screen.getByRole("region", { name: "任务结果" })).toHaveFocus();
  await expect.element(screen.getByRole("heading", { name: "验证历史的目标" })).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "查看故事线放行" }));
  await expect.element(screen.getByRole("link", { name: "查看评审", exact: true })).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "查看子任务 1" }));
  const detail = screen.getByRole("region", { name: "子任务 1 · 第 2 次尝试" });
  await expect.element(detail.getByText("历史来源与核实过程", { exact: true })).toBeVisible();
  await expect.element(detail.getByText("完整执行输入", { exact: true })).not.toBeVisible();
  await userEvent.click(detail.getByText("查看执行输入", { exact: true }));
  await expect.element(detail.getByText("完整执行输入", { exact: true })).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "查看子任务 1" }))
    .toHaveAttribute("aria-pressed", "true");
  await expect
    .element(
      screen
        .getByRole("region", { name: "任务结果" })
        .getByText("正式结果仍可查看", { exact: true }),
    )
    .toBeVisible();
  window.history.replaceState({}, "", "/");
});
