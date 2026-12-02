import "../workbench.css";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { ProductApp } from "./ProductApp";

it("opens selectable step history from the real project task entry", async () => {
  window.history.replaceState({}, "", "/workbench#/projects/project-a");
  const activityReads: string[] = [];
  using _transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = String(input);
    expect(init?.method ?? "GET").toBe("GET");
    const base = "/api/workbench/projects/project-a";
    if (path.includes("/steps/") && path.includes("/activity?")) activityReads.push(path);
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
            status: "failed",
            statusLabel: "执行失败",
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
        status: "failed",
        message: "执行失败",
        detail: {
          taskId: "goal-history",
          title: "验证历史的目标",
          status: "failed",
          workflowVersion: "goal-plan/fixture",
          planOrigin: "goal",
          completedSteps: 2,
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
                status: "failed",
              },
            ],
            edges: [
              { from: "research", to: "review/research/approval" },
              { from: "review/research/approval", to: "write" },
            ],
          },
          activities: [],
          attemptEvidence: [
            {
              stepId: "research",
              attempt: 1,
              currentAction: "核实初版来源",
              lastActivityAt: "2026-06-29T12:34:56Z",
              agentTrail: { available: true },
              activities: [
                {
                  id: "research-attempt-1",
                  kind: "agenttrail",
                  title: "搜索初版来源",
                  time: "2026-06-29T12:34:56Z",
                  actor: "研究岗",
                  stepId: "research",
                },
              ],
            },
          ],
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
            input: "### 核实来源\n\n- 检查 `report.csv`",
            output:
              "**研究产出仍可查看**\n\n| 来源 | 日期 |\n| --- | --- |\n| 年报 | 2026 |\n\n```text\nverified\n```\n\n[原始来源](https://example.com/report) [不安全链接](javascript:alert%281%29)",
            dependsOn: [],
          },
          {
            id: "write",
            nodeId: "写作岗",
            status: "failed",
            attempt: 1,
            input: "整理报告",
            message: "缺少可核实的引用。",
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
    if (path.includes("/steps/research/activity") && path.includes("historicalAttempt=1")) {
      expect(path).toContain("expectedAttempt=2");
      return Response.json({
        stepId: "research",
        attempt: 1,
        agentTrail: { available: true },
        currentAction: "已找到历史执行证据",
        activities: [],
      });
    }
    if (path.includes("/steps/research/activity"))
      return Response.json({
        stepId: "research",
        attempt: 2,
        agentTrail: { available: false, reason: "AgentTrail 未连接" },
        activities: [],
      });
    if (path.includes("/steps/write/activity"))
      return Response.json({
        stepId: "write",
        attempt: 1,
        agentTrail: { available: true },
        currentAction: "正在整理报告",
        activities: [],
      });
    if (path.includes("/steps/write/messages"))
      return Response.json({ messages: [], nextCursor: null });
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
  expect(activityReads).toEqual([]);
  const inputsAndOutputs = detail.getByRole("region", { name: "步骤输入与产出" });
  await expect
    .element(inputsAndOutputs.getByRole("heading", { name: "核实来源", level: 3 }))
    .toBeVisible();
  await expect
    .element(inputsAndOutputs.getByRole("listitem").getByText("report.csv"))
    .toBeVisible();
  const table = inputsAndOutputs.getByRole("table");
  await expect.element(table.getByRole("cell", { name: "年报" })).toBeVisible();
  expect([...table.element().childNodes].map((node) => node.nodeName)).toEqual(["THEAD", "TBODY"]);
  await expect.element(inputsAndOutputs.getByText("verified", { exact: true })).toBeVisible();
  await expect.element(inputsAndOutputs.getByText("输入", { exact: true })).toBeVisible();
  await expect.element(inputsAndOutputs.getByText("产出", { exact: true })).toBeVisible();
  await expect
    .element(inputsAndOutputs.getByRole("link", { name: "原始来源" }))
    .toHaveAttribute("href", "https://example.com/report");
  await expect
    .element(inputsAndOutputs.getByRole("link", { name: "不安全链接" }))
    .not.toBeInTheDocument();
  const activity = detail.getByText("步骤活动", { exact: true });
  (activity.element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(detail.getByText("AgentTrail 未连接", { exact: true })).toBeVisible();
  expect(activityReads).toEqual([
    expect.stringMatching(/\/steps\/research\/activity\?expectedAttempt=2$/),
  ]);
  await expect.element(detail.getByText("搜索初版来源", { exact: true })).not.toBeVisible();
  (detail.getByText("第 1 次尝试", { exact: true }).element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(detail.getByText("搜索初版来源", { exact: true })).toBeVisible();
  await expect
    .element(detail.getByText("AgentTrail 已关联此尝试。", { exact: true }))
    .toBeVisible();
  await userEvent.click(detail.getByRole("button", { name: "查看历史活动" }));
  await expect.element(detail.getByText("已找到历史执行证据", { exact: true })).toBeVisible();
  await expect.element(detail.getByText("AgentTrail 未连接", { exact: true })).toBeVisible();
  await expect.element(detail.getByText("完整执行输入", { exact: true })).not.toBeVisible();
  await userEvent.click(detail.getByText("查看执行输入", { exact: true }));
  await expect.element(detail.getByText("完整执行输入", { exact: true })).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "查看子任务 1" }))
    .toHaveAttribute("aria-pressed", "true");
  await userEvent.click(activity);
  await expect
    .element(detail.getByText("AgentTrail 未连接", { exact: true }))
    .not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "查看子任务 2" }));
  const writing = screen.getByRole("region", { name: "子任务 2 · 第 1 次尝试" });
  await expect.element(writing.getByText("缺少可核实的引用。", { exact: true })).toBeVisible();
  await expect.element(writing.getByText("失败摘要", { exact: true })).toBeVisible();
  await expect.element(writing.getByText("尚无产出", { exact: true })).toBeVisible();
  await expect.element(writing.getByRole("heading", { name: "核实来源" })).not.toBeInTheDocument();
  expect(activityReads).toHaveLength(2);
  await userEvent.click(writing.getByText("步骤活动", { exact: true }));
  await expect.element(writing.getByText("正在整理报告", { exact: true })).toBeVisible();
  expect(activityReads.at(-1)).toMatch(/\/steps\/write\/activity\?expectedAttempt=1$/);
  await expect
    .element(writing.getByText("已找到历史执行证据", { exact: true }))
    .not.toBeInTheDocument();

  const results = screen.getByRole("region", { name: "任务结果" });
  await userEvent.click(results.getByRole("link", { name: "预览结果" }));
  await expect
    .element(
      screen
        .getByRole("dialog", { name: "正式交付物" })
        .getByText("正式结果仍可查看", { exact: true }),
    )
    .toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(results.getByRole("button", { name: "下载结果" })).toBeVisible();
  window.history.replaceState({}, "", "/");
});

it("opens a historical manual step using its recorded attempt and keeps activity collapsed", async () => {
  window.history.replaceState({}, "", "/workbench#/projects/project-a/tasks/manual-history");
  const base = "/api/workbench/projects/project-a";
  const taskPath = `${base}/tasks/manual-history`;
  using _transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = String(input);
    expect(init?.method ?? "GET").toBe("GET");
    if (path === base) return Response.json({ id: "project-a", name: "研究项目", teamId: null });
    if (path === `${base}/activity`) return Response.json({ tasks: [], workflows: [] });
    if (path === taskPath)
      return Response.json({
        taskId: "manual-history",
        title: "历史派发任务",
        status: "failed",
        workflowVersion: "reports/v1",
        planOrigin: "workflow",
        completedSteps: 1,
        totalSteps: 2,
        input: { title: "项目派发输入" },
        agentTrail: { available: false },
        graph: {
          steps: [
            {
              id: "draft",
              title: "初稿",
              agentName: "研究岗",
              status: "done",
              attempt: 2,
            },
            {
              id: "publish",
              title: "发布",
              agentName: "写作岗",
              status: "failed",
              attempt: 1,
            },
          ],
          edges: [{ from: "draft", to: "publish" }],
        },
        activities: [],
        attemptEvidence: [
          { stepId: "draft", attempt: 1, currentAction: "旧版初稿活动", activities: [] },
          { stepId: "draft", attempt: 2, currentAction: "修订稿活动", activities: [] },
          { stepId: "publish", attempt: 1, currentAction: "发布尝试活动", activities: [] },
        ],
        conversations: [
          {
            label: "只读观察",
            scope: { taskId: "manual-history", kind: "observer", stepId: null },
          },
          {
            label: "初稿记录",
            scope: { taskId: "manual-history", kind: "step-thread", stepId: "draft" },
          },
        ],
      });
    if (path === `${taskPath}/workflow-version`)
      return Response.json({ projectId: "project-a", workflowVersionId: "reports/v1", steps: [] });
    if (path === `${taskPath}/events`) return new Response(new ReadableStream());
    if (path === `${taskPath}/messages?kind=observer`)
      return Response.json({ messages: [], nextCursor: null });
    if (path === `${taskPath}/messages?kind=step-thread&stepId=draft&attempt=1`)
      return Response.json({
        messages: [],
        nextCursor: null,
        stepDetails: { failureSummary: "初稿失败原因" },
      });
    if (path === `${taskPath}/messages?kind=step-thread&stepId=draft&attempt=2`)
      return Response.json({
        messages: [
          {
            id: "input-2",
            role: "user",
            text: "### 修订稿输入",
            status: "sent",
            textTruncated: true,
          },
        ],
        nextCursor: null,
        stepDetails: { output: { text: "**修订稿产出**" } },
      });
    if (path === `${taskPath}/messages?kind=step-thread&stepId=publish&attempt=1`)
      return Response.json({
        messages: [],
        nextCursor: null,
        stepDetails: { failureSummary: "发布失败原因" },
      });
    if (path === `${taskPath}/result`) return Response.json({ taskStatus: "failed" });
    if (path === `${taskPath}/execution/result`) return Response.json(null);
    if (path === `${taskPath}/review`) return Response.json({}, { status: 404 });
    throw new Error(`Unexpected request: ${path}`);
  });
  await using screen = await render(<ProductApp />);
  const draftNode = screen.getByRole("button", { name: "查看初稿" });
  await expect.element(draftNode).toBeVisible();
  (draftNode.element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  const draft = screen.getByRole("region", { name: "初稿 · 第 2 次尝试" });
  const inputsAndOutputs = draft.getByRole("region", { name: "步骤输入与产出" });
  await expect.element(inputsAndOutputs.getByRole("heading", { name: "修订稿输入" })).toBeVisible();
  await expect.element(inputsAndOutputs.getByText("记录已截断", { exact: true })).toBeVisible();
  await expect.element(inputsAndOutputs.getByText("修订稿产出", { exact: true })).toBeVisible();
  await expect.element(draft.getByText("修订稿活动", { exact: true })).not.toBeInTheDocument();
  await userEvent.click(draft.getByText("步骤活动", { exact: true }));
  await expect.element(draft.getByText("修订稿活动", { exact: true })).toBeVisible();
  await userEvent.click(draft.getByText("第 1 次尝试", { exact: true }));
  await expect.element(draft.getByText("旧版初稿活动", { exact: true })).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "查看发布" }));
  const publish = screen.getByRole("region", { name: "发布 · 第 1 次尝试" });
  await expect.element(publish.getByText("失败摘要", { exact: true })).toBeVisible();
  await expect.element(publish.getByText("发布失败原因", { exact: true })).toBeVisible();
  await expect.element(publish.getByText("尚无产出", { exact: true })).toBeVisible();
  await expect.element(publish.getByText("发布尝试活动", { exact: true })).not.toBeInTheDocument();
  await userEvent.click(publish.getByText("步骤活动", { exact: true }));
  await expect.element(publish.getByText("发布尝试活动", { exact: true })).toBeVisible();
  await expect.element(publish.getByText("修订稿活动", { exact: true })).not.toBeInTheDocument();
  await expect.element(screen.getByRole("link", { name: "查看结果" })).toBeVisible();
  window.location.hash =
    "#/projects/project-a/tasks/manual-history?section=step&step=draft&attempt=1";
  await expect.element(screen.getByRole("region", { name: "节点运行详情" })).toHaveFocus();
  const firstDraft = screen.getByRole("region", { name: "初稿 · 第 1 次尝试" });
  await expect.element(firstDraft.getByText("失败摘要", { exact: true })).toBeVisible();
  await expect.element(firstDraft.getByText("初稿失败原因", { exact: true })).toBeVisible();
  await expect.element(firstDraft.getByText("修订稿产出", { exact: true })).not.toBeInTheDocument();
  window.history.replaceState({}, "", "/");
});
