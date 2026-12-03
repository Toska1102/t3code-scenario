import { afterEach, beforeAll, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { ProductApp } from "./ProductApp";

beforeAll(() => page.viewport(1440, 900));

const project = { id: "project-a", name: "研究项目", teamId: "team-a", workDirectory: null };

afterEach(() => {
  vi.restoreAllMocks();
  window.history.replaceState({}, "", "/");
  sessionStorage.clear();
});

it("opens a scoped root conversation, replies to a clarification and previews the saved result", async () => {
  window.history.replaceState({}, "", "/");
  const writes: { path: string; body: unknown }[] = [];
  const activityReads: string[] = [];
  const citations = [
    { stance: "opposes", stepId: "research", blockId: "old-counter", text: "**旧反证**" },
    { stance: "supports", stepId: "source", blockId: "old-source", text: "**旧来源**" },
  ].map(({ stance, stepId, blockId, text }) => ({
    stance,
    text,
    reference: {
      projectId: project.id,
      taskId: "older-task",
      stepId,
      attempt: 1,
      blockId,
      start: 0,
      end: text.length,
      digest: "0".repeat(64),
      version: 2,
      sourceRevision: 1,
    },
  }));
  let finished = false;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = String(input);
    if (path.includes("/steps/research/activity?")) activityReads.push(path);
    if (path.endsWith("/goals/older-task/evidence/read")) {
      const body = JSON.parse(String(init?.body));
      const citation = citations.find(
        ({ reference }) => reference.blockId === body.reference.blockId,
      )!;
      expect(body).toEqual({
        reference: citation.reference,
        historical: { stepId: "research", attempt: 1 },
      });
      return Response.json({ ...citation, range: { start: 0, end: citation.text.length } });
    }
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
    if (path === "/api/workbench/tasks/older-task/review")
      return Response.json({
        currentUserId: "reviewer",
        task: {
          task: { taskId: "older-task", steps: [] },
          stepRuns: {},
          version: 2,
          reviews: [1, 2].map((attempt) => ({
            taskId: "older-task",
            stepId: "review/research",
            attempt,
            outputAttempts: { research: attempt },
            assignedReviewerId: "reviewer",
            decidedByActorId: "reviewer",
            status: "approved",
          })),
        },
      });
    if (path === "/api/workbench/projects/project-a/chat?after=5")
      return Response.json({ version: 1, messages: [] });
    if (path === "/api/workbench/projects/project-a/chat")
      return Response.json({
        version: 1,
        after: 5,
        messages: [
          {
            id: "review-message",
            projectId: project.id,
            taskId: "older-task",
            actorId: "root",
            actorName: "项目负责人",
            createdAt: "2025-12-01T12:00:00.000Z",
            kind: "review",
            text: "请评审 **研究结果**。",
            step: { id: "review/research", attempt: 2 },
          },
          {
            id: "blocker-message",
            projectId: project.id,
            taskId: "older-task",
            actorId: "root",
            createdAt: "2025-12-01T12:00:00.000Z",
            kind: "blocked",
            text: "请补充材料。",
            step: { id: "research", attempt: 1 },
          },
        ],
      });
    if (
      path.endsWith(
        "/goals/older-task/steps/research/messages?expectedAttempt=2&historicalAttempt=1",
      )
    )
      return Response.json({
        messages: [
          { id: "old-result", role: "assistant", text: "第一次尝试的运行记录", status: "sent" },
        ],
        nextCursor: null,
        attemptDetails: {
          input: "第一次尝试的调研要求",
          sentInput: "发送的输入\n\n  **保留原文**",
          output: "第一次尝试的报告",
          failureSummary: "第一次尝试的错误摘要",
          handoff: {
            question: "调研",
            conclusions: ["旧结论"],
            measurements: [],
            unresolved: [],
            evidence: citations.map(({ stance, reference }) => ({ stance, reference })),
          },
        },
      });
    if (
      path.endsWith(
        "/goals/older-task/steps/research/activity?expectedAttempt=2&historicalAttempt=1",
      )
    )
      return Response.json({
        stepId: "research",
        attempt: 1,
        agentTrail: { available: false },
        activities: [],
        currentAction: "第一次尝试的活动",
      });
    if (path.endsWith("/goals/older-task"))
      return Response.json({
        taskId: "older-task",
        goal: "旧任务",
        status: "completed",
        message: "旧会话记录",
        result: null,
        steps: [
          {
            id: "research",
            title: "招聘调研",
            status: "succeeded",
            attempt: 2,
            output: "仅第二次尝试的产出",
          },
        ],
      });
    if (path === "/api/workbench/projects/project-a/activity")
      return Response.json({ tasks: [], workflows: [] });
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
  const chat = screen.getByRole("region", { name: "项目群聊", exact: true });
  await expect.element(chat.getByText("研究结果", { exact: true })).toBeVisible();
  const list = screen.getByRole("region", { name: "项目任务", exact: true });
  await expect.element(list.getByText("暂无项目任务。", { exact: true })).toBeVisible();
  await expect.element(list.getByRole("link", { name: "描述要做的事" })).not.toBeInTheDocument();
  window.location.hash = "#/projects/project-a/goals/root-task";
  await expect.element(chat.getByRole("heading", { name: "项目群聊" })).toBeVisible();
  await expect.element(chat.getByText("研究结果", { exact: true })).toBeVisible();
  expect(chat.getByText("研究结果", { exact: true }).element().tagName).toBe("STRONG");
  await expect
    .element(chat.getByRole("link", { name: "查看评审" }))
    .toHaveAttribute(
      "href",
      "#/projects/project-a/goals/older-task?section=review&step=review%2Fresearch&attempt=2",
    );
  expect(window.location.hash).toBe("#/projects/project-a/goals/root-task");
  await expect.element(screen.getByText("请补充招聘地区。", { exact: true })).toBeVisible();
  await expect.element(screen.getByRole("region", { name: "子任务进度（只读）" })).toBeVisible();
  expect(screen.container.querySelector('[aria-label="子任务进度（只读）"] textarea')).toBeNull();
  await userEvent.fill(screen.getByRole("textbox", { name: "发给根节点" }), "上海");
  await userEvent.click(screen.getByRole("button", { name: "发送给根节点" }));
  await userEvent.click(screen.getByRole("link", { name: "预览结果" }));
  await expect.element(screen.getByRole("dialog", { name: "正式交付物" })).toBeVisible();
  await expect
    .element(
      screen
        .getByRole("dialog", { name: "正式交付物" })
        .getByText("正式结论：优先在上海招聘。", { exact: true }),
    )
    .toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(screen.getByRole("dialog", { name: "正式交付物" })).not.toBeInTheDocument();
  expect(writes).toEqual([
    {
      path: "/api/workbench/projects/project-a/goals/root-task/messages",
      body: { text: "上海", requestId: expect.any(String) },
    },
  ]);
  await expect.element(screen.getByText("描述要做的事", { exact: false })).not.toBeInTheDocument();
  await userEvent.click(chat.getByRole("link", { name: "查看评审" }));
  await expect
    .element(screen.getByRole("region", { name: "评审 review/research · 尝试 2", exact: true }))
    .toHaveFocus();
  const oldReview = screen.getByRole("region", {
    name: "评审 review/research · 尝试 1",
    exact: true,
  });
  await userEvent.click(oldReview.getByRole("link", { name: "查看 research · 第 1 次尝试" }));
  const attempt = screen.getByRole("region", { name: "节点运行详情" });
  await expect.element(attempt).toHaveFocus();
  await expect
    .element(attempt.getByRole("heading", { name: "招聘调研 · 第 1 次尝试", exact: true }))
    .toBeVisible();
  await expect.element(attempt.getByText("第一次尝试的运行记录", { exact: true })).toBeVisible();
  const details = attempt.getByRole("region", { name: "步骤输入与产出" });
  await expect.element(details.getByText("第一次尝试的调研要求", { exact: true })).toBeVisible();
  await expect.element(details.getByText("第一次尝试的报告", { exact: true })).toBeVisible();
  await expect.element(details.getByText("失败摘要", { exact: true })).toBeVisible();
  await expect.element(details.getByText("第一次尝试的错误摘要", { exact: true })).toBeVisible();
  await expect.element(attempt.getByText("仅第二次尝试的产出")).not.toBeInTheDocument();
  await userEvent.click(attempt.getByText("已发送的执行输入", { exact: true }));
  expect(attempt.getByText("发送的输入", { exact: false }).element().textContent).toBe(
    "发送的输入\n\n  **保留原文**",
  );
  const evidence = attempt.getByRole("region", { name: "证据引用" });
  await userEvent.click(evidence.getByRole("button", { name: /反证.*old-counter/ }));
  await expect.element(evidence.getByText("旧反证", { exact: true })).toBeVisible();
  await userEvent.click(evidence.getByRole("button", { name: /支持证据.*old-source/ }));
  await expect.element(evidence.getByText("旧来源", { exact: true })).toBeVisible();
  await expect
    .element(evidence.getByRole("link", { name: "查看来源步骤" }))
    .toHaveAttribute(
      "href",
      "#/projects/project-a/goals/older-task?section=step&step=source&attempt=1",
    );
  expect(activityReads).toEqual([]);
  await userEvent.click(attempt.getByText("步骤活动", { exact: true }));
  await expect.element(attempt.getByText("第一次尝试的活动", { exact: true })).toBeVisible();
  expect(activityReads).toEqual([
    expect.stringMatching(/\/steps\/research\/activity\?expectedAttempt=2&historicalAttempt=1$/),
  ]);
  await expect.element(chat.getByText("研究结果", { exact: true })).toBeVisible();
  await expect.element(chat.getByText("旧任务", { exact: false })).toBeVisible();
  await userEvent.click(chat.getByText("任务会话记录", { exact: true }));
  await expect.element(chat.getByText("旧会话记录", { exact: true })).toBeVisible();
  await userEvent.click(screen.getByRole("link", { name: "返回项目详情", exact: true }));
  await expect
    .element(
      screen
        .getByRole("region", { name: "项目任务", exact: true })
        .getByRole("button", { name: "新建任务", exact: true }),
    )
    .toBeVisible();
});

it("asks a selected role and files task feedback from project chat", async () => {
  window.history.replaceState({}, "", "/#/projects/project-a/goals/root-task");
  const chatPath = "/api/workbench/projects/project-a/chat";
  const writes: Record<string, unknown>[] = [];
  const messages: Record<string, unknown>[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = String(input);
    if (path.endsWith("/teams/team-a/organization"))
      return Response.json({
        organization: {
          rootNodeId: "root",
          nodes: [
            { id: "root", type: "role", name: "根岗位" },
            { id: "research", type: "role", name: "研究岗", assignee: { kind: "agent" } },
            { id: "offline", type: "role", name: "离线岗位", assignee: { kind: "agent" } },
          ],
        },
      });
    if (path === chatPath && init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      writes.push(body);
      const message = {
        projectId: "project-a",
        taskId: "root-task",
        roleId: "research",
        roleName: "研究岗",
        createdAt: "2025-12-01T12:00:00.000Z",
      };
      messages.push({
        ...message,
        id: `input-${writes.length}`,
        actorId: "user",
        text: body.text,
        kind: body.kind === "question" ? "role_question" : "role_feedback",
      });
      if (body.kind === "question")
        messages.push({
          ...message,
          id: "answer-1",
          actorId: "research",
          questionId: "input-1",
          kind: "role_reply",
          text: "已经核实来源。",
        });
      return Response.json({ messageId: `input-${writes.length}` }, { status: 202 });
    }
    if (path.startsWith(chatPath)) {
      const offset = Number(new URL(path, window.location.origin).searchParams.get("after"));
      return Response.json({
        version: 1,
        after: messages.length,
        messages: messages.slice(offset),
      });
    }
    if (path.endsWith("/goals/root-task"))
      return Response.json({
        taskId: "root-task",
        teamId: project.teamId,
        goal: "研究项目目标",
        status: "completed",
        message: "完成",
        result: null,
        steps: [],
      });
    return Response.json(project);
  });
  await using screen = await render(<ProductApp />);
  const chat = screen.getByRole("region", { name: "项目群聊" });
  const composer = chat.getByRole("textbox", { name: /发给/ });
  await expect.element(composer).toBeVisible();
  expect(chat.element().querySelectorAll("textarea")).toHaveLength(1);
  await expect.element(chat.getByRole("button", { name: "@ AI 岗位" })).not.toBeInTheDocument();
  await userEvent.fill(composer, "请@研");
  await userEvent.click(chat.getByRole("listbox").getByRole("option", { name: "研究岗" }));
  await userEvent.fill(composer, "来源核实了吗？");
  await userEvent.click(chat.getByRole("button", { name: "发送给研究岗" }));
  await expect.element(chat.getByText("已经核实来源。", { exact: true })).toBeVisible();
  await userEvent.fill(composer, "请@离线");
  await userEvent.click(chat.getByRole("listbox").getByRole("option", { name: "离线岗位" }));
  await userEvent.selectOptions(chat.getByRole("combobox", { name: "消息类型" }), "feedback");
  await userEvent.fill(composer, "下次先核实原始资料。");
  await userEvent.click(chat.getByRole("button", { name: "发送给离线岗位" }));
  await expect.element(chat.getByText("下次先核实原始资料。", { exact: true })).toBeVisible();
  expect(writes).toEqual([
    {
      kind: "question",
      requestId: expect.any(String),
      roleId: "research",
      task: { taskId: "root-task" },
      text: "来源核实了吗？",
    },
    {
      kind: "feedback",
      requestId: expect.any(String),
      roleId: "offline",
      task: { taskId: "root-task" },
      text: "下次先核实原始资料。",
    },
  ]);
});

it("sends a scoped plan change from project chat and resumes a root clarification after reload", async () => {
  window.history.replaceState({}, "", "/#/projects/project-a/goals/adjust-task");
  const writes: unknown[] = [];
  const request = {
    requestId: "pending-adjustment",
    action: "replan",
    stepId: "research",
    attempt: 2,
    nodeId: "research-role",
    planVersionId: "goal-plan/current",
    text: "增加区域数据",
  };
  let question: { request: typeof request; message: string } | undefined;
  const revisedVersionId = "goal-plan/revised";
  const at = "2025-01-01T00:00:00.000Z";
  let revised = false;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = String(input);
    if (init?.method === "POST") {
      expect(path).toBe("/api/workbench/projects/project-a/goals/adjust-task/adjustments");
      const body = JSON.parse(String(init.body));
      writes.push(body);
      revised = Boolean(body.clarifies);
      question = revised ? undefined : { request: body, message: "请问是哪个区域？" };
      return Response.json({ taskId: "adjust-task", requestId: body.requestId }, { status: 202 });
    }
    if (path.includes("/goals/adjust-task/plan?")) {
      const versionId = new URL(path, window.location.origin).searchParams.get("versionId");
      expect([request.planVersionId, revisedVersionId]).toContain(versionId);
      return Response.json({
        versionId,
        organizationRevision: 1,
        steps: [
          {
            id: "research",
            nodeId: "research-role",
            input: versionId === revisedVersionId ? "调研亚洲招聘数据" : "调研招聘数据",
            dependsOn: [],
            expectedOutput: "报告",
            taskType: "research",
          },
        ],
      });
    }
    if (path.endsWith("/goals/adjust-task"))
      return Response.json({
        taskId: "adjust-task",
        goal: "招聘调研任务",
        status: "completed",
        message: "已交付",
        result: revised
          ? {
              id: "revised-result",
              text: "新交付",
              planVersionId: revisedVersionId,
              attempts: [{ stepId: "research", attempt: 3 }],
            }
          : { id: "result", text: "原交付" },
        conversation: [
          {
            id: "result",
            text: "原交付",
            actorId: "root",
            role: "assistant",
            resultProvenance: {
              planVersionId: request.planVersionId,
              attempts: [{ stepId: "research", attempt: 2 }],
            },
          },
          ...(revised
            ? [
                {
                  id: "revised-result",
                  text: "新交付",
                  actorId: "root",
                  role: "assistant",
                  resultProvenance: {
                    planVersionId: revisedVersionId,
                    attempts: [{ stepId: "research", attempt: 3 }],
                  },
                },
              ]
            : []),
        ],
        execution: {
          executorName: "workbench-root-goal",
          executorVersion: 1,
          workflowVersionId: revised ? revisedVersionId : request.planVersionId,
        },
        ...(revised && { originalPlanVersionId: request.planVersionId }),
        steps: [
          {
            id: "research",
            title: "招聘调研步骤",
            nodeId: "research-role",
            attempt: revised ? 3 : 2,
            status: "succeeded",
          },
        ],
        adjustmentQuestion: question,
      });
    if (path.startsWith("/api/workbench/projects/project-a/chat"))
      return Response.json({
        version: 1,
        ...(revised && { after: 2 }),
        messages:
          revised && !path.endsWith("after=2")
            ? [
                {
                  id: "old-delivery",
                  kind: "delivery",
                  projectId: "project-a",
                  taskId: "adjust-task",
                  createdAt: at,
                  actorId: "root",
                  text: "原交付",
                  resultId: "result",
                },
                {
                  id: "new-delivery",
                  kind: "delivery",
                  projectId: "project-a",
                  taskId: "adjust-task",
                  createdAt: at,
                  actorId: "root",
                  text: "新交付",
                  resultId: "revised-result",
                },
              ]
            : [],
      });
    if (path === "/api/workbench/projects/project-a/activity")
      return Response.json({ tasks: [], workflows: [] });
    if (path === "/api/workbench/projects/project-a") return Response.json(project);
    if (path === "/api/workbench/projects") return Response.json({ projects: [project] });
    throw new Error(`Unexpected request ${path}`);
  });
  {
    await using screen = await render(<ProductApp />);
    const chat = screen.getByRole("region", { name: "项目群聊", exact: true });
    await expect.element(chat.getByRole("button", { name: "@ AI 岗位" })).not.toBeInTheDocument();
    await userEvent.click(chat.getByRole("button", { name: "调整任务", exact: true }));
    const dialog = screen.getByRole("dialog", { name: "调整任务" });
    await expect.element(dialog.getByText("招聘调研任务", { exact: true })).toBeVisible();
    await expect.element(dialog.getByText("goal-plan/current", { exact: false })).toBeVisible();
    await userEvent.selectOptions(dialog.getByRole("combobox", { name: "调整方式" }), "replan");
    await userEvent.fill(dialog.getByRole("textbox", { name: "调整意图" }), request.text);
    await userEvent.click(dialog.getByRole("button", { name: "提交根岗位确认" }));
    await expect.element(dialog).not.toBeInTheDocument();
    expect(writes).toEqual([{ ...request, requestId: expect.any(String) }]);
  }
  await using reloaded = await render(<ProductApp />);
  const chat = reloaded.getByRole("region", { name: "项目群聊", exact: true });
  await expect
    .element(chat.getByRole("button", { name: "调整任务", exact: true }))
    .not.toBeInTheDocument();
  await userEvent.click(chat.getByRole("button", { name: "补充调整说明" }));
  const dialog = reloaded.getByRole("dialog", { name: "调整任务" });
  await expect.element(dialog.getByText("请问是哪个区域？", { exact: true })).toBeVisible();
  await userEvent.fill(dialog.getByRole("textbox", { name: "调整意图" }), "亚洲地区");
  await userEvent.click(dialog.getByRole("button", { name: "提交根岗位确认" }));
  await expect.element(dialog).not.toBeInTheDocument();
  expect(writes[1]).toEqual({
    ...request,
    requestId: expect.any(String),
    clarifies: (writes[0] as typeof request).requestId,
    text: "亚洲地区",
  });
  await userEvent.click(reloaded.getByRole("button", { name: "查看当前计划" }));
  const currentPlan = reloaded.getByRole("dialog", { name: "当前执行计划" });
  await expect.element(currentPlan.getByText("调研亚洲招聘数据", { exact: true })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await userEvent.click(reloaded.getByRole("button", { name: "查看原始计划" }));
  const originalPlan = reloaded.getByRole("dialog", { name: "原始执行计划（只读）" });
  await expect.element(originalPlan.getByText("调研招聘数据", { exact: true })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  const deliveries = chat.getByRole("link", { name: "查看交付" });
  for (const [index, [text, provenance]] of (
    [
      ["原交付", "research/2"],
      ["新交付", "research/3"],
    ] as const
  ).entries()) {
    await userEvent.click(deliveries.nth(index));
    // Each exact result keeps the plan version and step attempts that produced it.
    await expect.element(reloaded.getByRole("link", { name: "预览结果" })).toBeVisible();
    expect(reloaded.container.textContent).toContain(`采用 ${provenance}`);
    await userEvent.click(reloaded.getByRole("link", { name: "预览结果" }));
    await expect
      .element(reloaded.getByRole("dialog").getByText(text, { exact: true }))
      .toBeVisible();
    await userEvent.keyboard("{Escape}");
  }
});

it("retries only the selected failed step and shows the queued adjustment and sent input", async () => {
  window.history.replaceState({}, "", "/#/projects/project-a/goals/retry-task");
  const writes: Record<string, unknown>[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = String(input);
    if (init?.method === "POST") {
      expect(path).toBe("/api/workbench/projects/project-a/goals/retry-task/adjustments");
      const body = JSON.parse(String(init.body));
      writes.push(body);
      return Response.json({ taskId: "retry-task", requestId: body.requestId }, { status: 202 });
    }
    if (path.includes("/goals/retry-task/steps/research/messages?"))
      return Response.json({
        messages: [],
        nextCursor: null,
        attemptDetails: { sentInput: "按原要求调研\n\n改用公开年报" },
      });
    if (path.includes("/goals/retry-task/steps/research/activity?"))
      return Response.json({ stepId: "research", attempt: 1, activities: [] });
    if (path.endsWith("/goals/retry-task"))
      return Response.json({
        taskId: "retry-task",
        goal: "比较招聘数据",
        status: "failed",
        message: "调研分支失败。",
        result: null,
        execution: {
          executorName: "workbench-root-goal",
          executorVersion: 1,
          workflowVersionId: "goal-plan/current",
        },
        steps: [
          { id: "research", title: "调研", nodeId: "research-role", attempt: 1, status: "failed" },
          { id: "check", title: "核对", nodeId: "check-role", attempt: 1, status: "succeeded" },
        ],
        ...(writes.length > 0 && {
          adjustmentProgress: {
            requestId: writes[0]!.requestId,
            stepId: "research",
            attempt: 1,
            status: "queued",
          },
        }),
      });
    if (path.startsWith("/api/workbench/projects/project-a/chat"))
      return Response.json({ version: 1, messages: [] });
    if (path === "/api/workbench/projects/project-a/activity")
      return Response.json({ tasks: [], workflows: [] });
    if (path === "/api/workbench/projects/project-a") return Response.json(project);
    if (path === "/api/workbench/projects") return Response.json({ projects: [project] });
    throw new Error(`Unexpected request ${path}`);
  });
  await using screen = await render(<ProductApp />);
  const chat = screen.getByRole("region", { name: "项目群聊", exact: true });
  await userEvent.click(chat.getByRole("button", { name: "调整任务", exact: true }));
  const dialog = screen.getByRole("dialog", { name: "调整任务" });
  const step = dialog.getByRole("combobox", { name: "当前步骤与目标岗位" });
  const action = dialog.getByRole("combobox", { name: "调整方式" });
  await userEvent.selectOptions(step, "check");
  await expect
    .element(action.getByRole("option", { name: "重试失败步骤" }))
    .not.toBeInTheDocument();
  await userEvent.selectOptions(step, "research");
  await userEvent.selectOptions(action, "retry");
  await expect.element(dialog.getByRole("textbox", { name: "调整意图" })).not.toBeInTheDocument();
  await userEvent.click(dialog.getByRole("button", { name: "重试此步骤" }));
  await expect.element(dialog).not.toBeInTheDocument();
  expect(writes).toEqual([
    {
      action: "retry",
      stepId: "research",
      attempt: 1,
      nodeId: "research-role",
      planVersionId: "goal-plan/current",
      text: "重试失败步骤，沿用原要求。",
      requestId: expect.any(String),
    },
  ]);
  await expect
    .element(chat.getByText("调研 · 尝试 1：调整已排队，当前批次结束后处理", { exact: true }))
    .toBeVisible();
  window.location.hash =
    "#/projects/project-a/goals/retry-task?section=step&step=research&attempt=1";
  const details = screen.getByRole("region", { name: "节点运行详情" });
  await userEvent.click(details.getByText("已发送的执行输入", { exact: true }));
  expect(details.getByText("按原要求调研", { exact: false }).element().textContent).toBe(
    "按原要求调研\n\n改用公开年报",
  );
});

it("recovers a task read and retries a failed root message without changing its request or exposing leaf chat", async () => {
  window.history.replaceState({}, "", "/#/projects/project-a/goals/recover-task");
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
  await expect.element(screen.getByRole("heading", { name: "项目群聊" })).toBeVisible();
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

it("keeps assigned reviews actionable on a failed goal and preserves review history", async () => {
  window.history.replaceState({}, "", "/#/projects/project-a/goals/reviewed-goal");
  const reviewIds = ["review/evidence/root/sources", "review/evidence/root/quality"];
  const decisions: Record<string, unknown>[] = [];
  let currentUserId = "signed-in-non-reviewer";
  let canOperate = true;
  const reviews = reviewIds.map((stepId) => ({
    taskId: "reviewed-goal",
    stepId,
    attempt: 2,
    status: "open",
    assignedReviewerId: "review-owner",
    outputAttempts: { evidence: 2 },
  }));
  const conversation = [
    { id: "goal", role: "user", text: "研究招聘方案", actorId: "goal-author" },
    { id: "plan/0", role: "assistant", text: "请补充招聘地区。", actorId: "root" },
    { id: "user/answer", role: "user", text: "上海", actorId: "answer-author" },
  ];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = String(input);
    if (path === "/api/workbench/reviews/decide") {
      const decision = JSON.parse(String(init?.body));
      decisions.push(decision);
      if (decisions.length === 1) throw new TypeError("Connection lost");
      const record = reviews.find((entry) => entry.stepId === decision.stepId)!;
      Object.assign(record, {
        status: decision.decision === "approve" ? "approved" : "returned",
        decidedByActorId: currentUserId,
        reason: decision.reason,
      });
      return Response.json({ review: record });
    }
    if (path === "/api/workbench/tasks/reviewed-goal/review")
      return Response.json({
        currentUserId,
        canOperate,
        actionableReviewCount:
          currentUserId === "review-owner" && canOperate
            ? reviews.filter((entry) => entry.status === "open").length
            : 0,
        task: {
          task: {
            taskId: "reviewed-goal",
            steps: [
              { stepId: "evidence", dependsOn: [], executor: "研究岗位" },
              ...reviewIds.map((stepId) => ({
                stepId,
                dependsOn: ["evidence"],
                executor: "人工审核",
                reviewerId: "review-owner",
                assignedReviewerOnly: true,
              })),
            ],
          },
          stepRuns: Object.fromEntries([
            ["evidence", { stepId: "evidence", status: "succeeded", attempt: 2 }],
            ...reviews.map((entry) => [
              entry.stepId,
              {
                stepId: entry.stepId,
                status: entry.status === "open" ? "waitingReview" : entry.status,
                attempt: 2,
              },
            ]),
          ]),
          reviews,
          version: 1,
        },
      });
    if (path.endsWith("/goals/reviewed-goal"))
      return Response.json({
        taskId: "reviewed-goal",
        goal: "研究招聘方案",
        status: "failed",
        message: "Independent drafting branch failed.",
        result: null,
        conversation,
        steps: [
          { id: "evidence", status: "succeeded", attempt: 2, output: "Internal leaf evidence" },
        ],
      });
    return Response.json(project);
  });
  {
    await using screen = await render(<ProductApp />);
    const first = screen.getByRole("region", { name: `评审 ${reviewIds[0]}`, exact: true });
    await expect.element(first.getByText("Internal leaf evidence")).toBeVisible();
    await expect.element(first.getByText(/指定负责人 review-owner/)).toBeVisible();
    await expect.element(screen.getByRole("link", { name: /待我处理/ })).not.toBeInTheDocument();
    await expect
      .element(first.getByRole("button", { name: "通过", exact: true }))
      .not.toBeInTheDocument();
  }
  currentUserId = "review-owner";
  canOperate = false;
  {
    await using screen = await render(<ProductApp />);
    const first = screen.getByRole("region", { name: `评审 ${reviewIds[0]}`, exact: true });
    await expect.element(first.getByText("Internal leaf evidence")).toBeVisible();
    await expect
      .element(first.getByRole("button", { name: "通过", exact: true }))
      .not.toBeInTheDocument();
    await expect.element(screen.getByRole("link", { name: /待我处理/ })).not.toBeInTheDocument();
  }
  canOperate = true;
  {
    await using screen = await render(<ProductApp />);
    const first = screen.getByRole("region", { name: `评审 ${reviewIds[0]}`, exact: true });
    await expect
      .element(screen.getByRole("status", { name: "任务状态" }))
      .toHaveTextContent("失败");
    const pending = screen.getByRole("link", { name: "待我处理 · 2 条" });
    await userEvent.click(pending);
    await expect.element(screen.getByRole("region", { name: "人工评审" })).toHaveFocus();
    await userEvent.click(first.getByRole("button", { name: "通过", exact: true }));
    await expect.element(first.getByRole("alert")).toBeVisible();
    await userEvent.click(first.getByRole("button", { name: "通过", exact: true }));
    await expect.element(screen.getByRole("region", { name: "评审历史" })).toBeVisible();
    await expect.element(screen.getByRole("link", { name: "待我处理 · 1 条" })).toBeVisible();
    const second = screen.getByRole("region", { name: `评审 ${reviewIds[1]}`, exact: true });
    await userEvent.fill(second.getByRole("textbox", { name: "退回原因（必填）" }), "核实来源");
    await userEvent.selectOptions(second.getByRole("combobox", { name: "返工目标" }), "evidence");
    await userEvent.click(second.getByRole("button", { name: "退回", exact: true }));
    await expect.element(screen.getByText("核实来源", { exact: true })).toBeVisible();
    await expect.element(screen.getByRole("link", { name: /待我处理/ })).not.toBeInTheDocument();
    expect(decisions[0]).toEqual(decisions[1]);
    expect(decisions[1]).toMatchObject({
      taskId: "reviewed-goal",
      stepId: reviewIds[0],
      attempt: 2,
      requestId: expect.any(String),
    });
    expect(decisions[2]).toMatchObject({
      stepId: reviewIds[1],
      attempt: 2,
      decision: "return",
      returnToStepId: "evidence",
      requestId: expect.any(String),
    });
    expect(decisions[2]!.requestId).not.toBe(decisions[1]!.requestId);
    expect(decisions.every((entry) => !("actorId" in entry))).toBe(true);
  }
  await using screen = await render(<ProductApp />);
  const rootConversation = screen.getByRole("region", { name: "项目群聊" });
  await userEvent.click(rootConversation.getByText("任务会话记录", { exact: true }));
  await expect
    .element(rootConversation.getByText("请补充招聘地区。", { exact: true }))
    .toBeVisible();
  await expect.element(rootConversation.getByText("上海", { exact: true })).toBeVisible();
  expect((await rootConversation.element()).textContent).not.toContain("Internal leaf evidence");
  await expect
    .element(
      screen.getByRole("region", { name: "评审历史" }).getByText("核实来源", { exact: true }),
    )
    .toBeVisible();
});

it("keeps a step-scoped draft and request anchor across page and sidebar switches", async () => {
  window.history.replaceState({}, "", "/#/projects/project-a/goals/root-task");
  const writes: { path: string; body: Record<string, unknown> }[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = String(input);
    if (init?.method === "POST" && path.endsWith("/messages")) {
      const body = JSON.parse(String(init.body));
      writes.push({ path, body });
      return new Response(null, { status: 204 });
    }
    if (path.endsWith("/goals/root-task"))
      return Response.json({
        taskId: "root-task",
        goal: "研究招聘方案",
        status: "running",
        message: null,
        result: null,
        steps: [
          {
            id: "research",
            title: "招聘调研",
            executor: "招聘研究岗",
            status: "succeeded",
            dependsOn: [],
            attempt: 1,
          },
        ],
      });
    if (path === "/api/workbench/projects/project-a/chat")
      return Response.json({ version: 1, after: 0, messages: [] });
    if (path === "/api/workbench/projects/project-a/chat?after=0")
      return Response.json({ version: 1, messages: [] });
    if (path === "/api/workbench/projects/project-a/activity")
      return Response.json({ tasks: [], workflows: [] });
    if (path === "/api/workbench/projects/project-a") return Response.json(project);
    if (path === "/api/workbench/projects") return Response.json({ projects: [project] });
    if (path === "/api/workbench/summary")
      return Response.json({ teams: 1, projects: 1, tasks: 0 });
    if (path === "/api/workbench/teams")
      return Response.json({ teams: [{ id: "team-a", name: "研究团队" }] });
    throw new Error(`Unexpected request ${path}`);
  });
  {
    await using screen = await render(<ProductApp />);
    // Manual scope switch from the plain task page into the step scope.
    await userEvent.click(screen.getByRole("button", { name: "research · #1" }));
    const composer = screen.getByRole("textbox", { name: "发给根节点" });
    await userEvent.type(composer, "针对调研的问题");
    // Leaving the page and returning keeps the draft under its original scope.
    window.location.hash = "#/projects/project-a";
    await expect.element(screen.getByRole("heading", { name: "研究项目" })).toBeVisible();
    window.location.hash = "#/projects/project-a/goals/root-task";
    // The pinned step scope and its draft survive the round trip.
    await expect.element(screen.getByRole("button", { name: "research · #1" })).toBeVisible();
    await expect
      .element(screen.getByRole("textbox", { name: "发给根节点" }))
      .toHaveValue("针对调研的问题");
    // Narrow-screen sidebar toggle must not lose the pinned step either.
    const conversationToggle = screen.getByRole("button", { name: /[收展].*右栏/ });
    await userEvent.click(conversationToggle);
    await userEvent.click(conversationToggle);
    await expect
      .element(screen.getByRole("textbox", { name: "发给根节点" }))
      .toHaveValue("针对调研的问题");
  }
  // A reload drops component state: the pinned scope and its draft must survive.
  {
    await using reloaded = await render(<ProductApp />);
    const pinned = reloaded.getByRole("button", { name: "research · #1" });
    await expect.element(pinned).toBeVisible();
    await expect.element(pinned).toHaveAttribute("aria-pressed", "true");
    await expect
      .element(reloaded.getByRole("textbox", { name: "发给根节点" }))
      .toHaveValue("针对调研的问题");
    await userEvent.click(reloaded.getByRole("button", { name: "发送给根节点" }));
  }
  expect(writes).toHaveLength(1);
  expect(writes[0]!.body).toMatchObject({
    text: "针对调研的问题",
    focus: { stepId: "research", attempt: 1 },
  });
  expect(typeof writes[0]!.body.requestId).toBe("string");
  window.history.replaceState({}, "", "/");
  sessionStorage.clear();
});

it("sends project-level ordinary chat through the root role queue without creating a goal", async () => {
  window.history.replaceState({}, "", "/#/projects/project-a");
  const chatWrites: Record<string, unknown>[] = [];
  const goalWrites: string[] = [];
  const chat = {
    version: 1 as const,
    after: 2,
    messages: [
      {
        id: "step-reply",
        projectId: project.id,
        taskId: "root-task",
        actorId: "root",
        createdAt: "2025-12-01T12:00:00.000Z",
        kind: "root_reply",
        text: "步骤回复",
        step: { id: "research", attempt: 1 },
      },
      {
        id: "project-reply",
        projectId: project.id,
        actorId: "root",
        roleId: "root",
        roleName: "root",
        createdAt: "2025-12-01T12:00:00.000Z",
        kind: "role_reply",
        questionId: "q1",
        text: "项目回复",
      },
    ],
  };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = String(input);
    if (init?.method === "POST") {
      if (path.endsWith("/chat")) {
        chatWrites.push(JSON.parse(String(init.body)));
        return Response.json({ messageId: "m1" }, { status: 202 });
      }
      goalWrites.push(path);
      return Response.json({ taskId: "surprise" }, { status: 200 });
    }
    if (path === "/api/workbench/teams/team-a/organization")
      return Response.json({
        organization: {
          rootNodeId: "root",
          nodes: [
            {
              id: "root",
              name: "root",
              type: "role",
              parentIds: [],
              responsibility: "",
              assignee: { kind: "agent", instanceId: "instance-1" },
              prompt: "",
              tools: null,
              tokenLimit: null,
              models: ["model-1"],
              reviewRules: [],
            },
          ],
        },
      });
    if (path === "/api/workbench/projects/project-a/chat") return Response.json(chat);
    if (path === "/api/workbench/projects/project-a/chat?after=0")
      return Response.json({ version: 1, messages: [] });
    if (path === "/api/workbench/projects/project-a/activity")
      return Response.json({ tasks: [], workflows: [] });
    if (path === "/api/workbench/projects/project-a") return Response.json(project);
    if (path === "/api/workbench/projects") return Response.json({ projects: [project] });
    if (path === "/api/workbench/summary")
      return Response.json({ teams: 1, projects: 1, tasks: 0 });
    if (path === "/api/workbench/teams")
      return Response.json({ teams: [{ id: "team-a", name: "研究团队" }] });
    throw new Error(`Unexpected request ${path}`);
  });
  await using screen = await render(<ProductApp />);
  const composer = screen.getByRole("textbox", { name: "发给root" });
  await expect.element(composer).toBeVisible();
  // No task rails on the project page, so no rail collapse control is offered there.
  expect(
    Array.from(screen.container.querySelectorAll(".goal-thread-header button")).some((button) =>
      button.textContent?.includes("收起右栏"),
    ),
  ).toBe(false);
  await userEvent.fill(composer, "项目整体进度如何？");
  await userEvent.click(screen.getByRole("button", { name: "发送给root" }));
  await expect.element(composer).toHaveValue("");
  expect(chatWrites).toHaveLength(1);
  expect(chatWrites[0]!).toMatchObject({
    kind: "question",
    roleId: "root",
    text: "项目整体进度如何？",
  });
  expect(chatWrites[0]!.task).toBeUndefined();
  expect(goalWrites).toEqual([]);
  // Scope labels are openable links back to their original object (story 8).
  const stepScope = screen.getByRole("link", { name: "打开步骤" });
  expect((stepScope.element() as HTMLAnchorElement).hash).toBe(
    "#/projects/project-a/goals/root-task?section=step&step=research&attempt=1",
  );
  const projectScope = screen.getByRole("link", { name: "项目群聊" });
  expect((projectScope.element() as HTMLAnchorElement).hash).toBe("#/projects/project-a");
  await userEvent.click(
    screen.getByRole("region", { name: "项目任务" }).getByRole("button", { name: "新建任务" }),
  );
  await expect.poll(() => window.location.hash).toBe("#/projects/project-a/goals/surprise");
  expect(goalWrites).toEqual(["/api/workbench/projects/project-a/goals/drafts"]);
  window.history.replaceState({}, "", "/");
  sessionStorage.clear();
});

it("answers project chat as ordinary Q&A and points delegation at New task", async () => {
  window.history.replaceState({}, "", "/#/projects/project-a");
  const chatWrites: Record<string, unknown>[] = [];
  const otherWrites: string[] = [];
  const chat = {
    version: 1 as const,
    after: 2,
    messages: [
      {
        id: "delegation-question",
        projectId: project.id,
        actorId: "admin",
        roleId: "root",
        roleName: "root",
        createdAt: "2025-12-01T12:00:00.000Z",
        kind: "role_question",
        text: "把年报要点整理成一份给管理层的清单。",
      },
      {
        id: "delegation-reply",
        projectId: project.id,
        actorId: "root",
        roleId: "root",
        roleName: "root",
        createdAt: "2025-12-01T12:00:01.000Z",
        kind: "role_reply",
        questionId: "delegation-question",
        text: "这需要一项新任务。",
        action: { kind: "new_task" },
      },
    ],
  };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = String(input);
    if (init?.method === "POST") {
      if (path.endsWith("/chat")) {
        chatWrites.push(JSON.parse(String(init.body)));
        return Response.json({ messageId: "m1" }, { status: 202 });
      }
      otherWrites.push(path);
      throw new Error(`Unexpected write: ${path}`);
    }
    if (path === "/api/workbench/teams/team-a/organization")
      return Response.json({
        organization: {
          rootNodeId: "root",
          nodes: [
            {
              id: "root",
              name: "root",
              type: "role",
              parentIds: [],
              responsibility: "",
              assignee: { kind: "agent", instanceId: "instance-1" },
              prompt: "",
              tools: null,
              tokenLimit: null,
              models: ["model-1"],
              reviewRules: [],
            },
            {
              id: "analyst",
              name: "研究岗",
              type: "role",
              parentIds: ["root"],
              responsibility: "",
              assignee: { kind: "agent", instanceId: "instance-2" },
              prompt: "",
              tools: null,
              tokenLimit: null,
              models: ["model-1"],
              reviewRules: [],
            },
          ],
        },
      });
    if (path === "/api/workbench/projects/project-a/chat") return Response.json(chat);
    if (path === "/api/workbench/projects/project-a/chat?after=0")
      return Response.json({ version: 1, messages: [] });
    if (path === "/api/workbench/projects/project-a/chat/roles")
      return Response.json([
        { id: "root", name: "root" },
        { id: "analyst", name: "研究岗" },
      ]);
    if (path === "/api/workbench/projects/project-a/activity")
      return Response.json({ tasks: [], workflows: [] });
    if (path === "/api/workbench/projects/project-a") return Response.json(project);
    if (path === "/api/workbench/projects") return Response.json({ projects: [project] });
    if (path === "/api/workbench/summary")
      return Response.json({ teams: 1, projects: 1, tasks: 0 });
    if (path === "/api/workbench/teams")
      return Response.json({ teams: [{ id: "team-a", name: "研究团队" }] });
    throw new Error(`Unexpected request ${path}`);
  });
  await using screen = await render(<ProductApp />);
  const composer = screen.getByRole("textbox", { name: "发给root" });
  await expect.element(composer).toBeVisible();
  // No task rails on the project page, so no rail collapse control is offered there.
  expect(
    Array.from(screen.container.querySelectorAll(".goal-thread-header button")).some((button) =>
      button.textContent?.includes("收起右栏"),
    ),
  ).toBe(false);
  await userEvent.fill(composer, "项目整体进度如何？");
  await userEvent.click(screen.getByRole("button", { name: "发送给root" }));
  await expect.poll(() => chatWrites).toHaveLength(1);
  // Ordinary project Q&A stays a root question with no task anchor.
  expect(chatWrites[0]).toMatchObject({
    kind: "question",
    roleId: "root",
    text: "项目整体进度如何？",
  });
  expect(chatWrites[0]!.task).toBeUndefined();
  // The guidance sentence is the UI's own localized copy, not text the server
  // stored: the recorded reply is only the role's answer.
  expect(chat.messages[1]!.text).not.toContain("如需开始这项工作");
  const guidanceText = page
    .getByRole("listitem")
    .filter({ hasText: "这需要一项新任务。" })
    .getByText("如需开始这项工作，请点「新建任务」建立草稿。");
  await expect.element(guidanceText).toBeVisible();
  expect(otherWrites).toEqual([]);
  const guidance = screen
    .getByRole("listitem")
    .filter({ hasText: "如需开始这项工作" })
    .getByRole("button", { name: "新建任务" });
  await expect.element(guidance).toBeEnabled();
  // The same textarea routes a question to a project role after an inline mention.
  const input = composer.element();
  await userEvent.fill(composer, "请@研究");
  await userEvent.selectOptions(screen.getByRole("combobox", { name: "AI 岗位" }), "analyst");
  const addressed = screen.getByRole("textbox", { name: "发给研究岗" });
  expect(addressed.element()).toBe(input);
  await userEvent.fill(addressed, "谁在核实来源？");
  await userEvent.click(screen.getByRole("button", { name: "发送给研究岗" }));
  await expect.poll(() => chatWrites).toHaveLength(2);
  expect(chatWrites[1]).toMatchObject({
    kind: "question",
    roleId: "analyst",
    text: "谁在核实来源？",
  });
  expect(chatWrites[1]!.task).toBeUndefined();
  expect(otherWrites).toEqual([]);
  window.history.replaceState({}, "", "/");
  sessionStorage.clear();
});

it("keeps the preview and legacy suggestion read-only and links the chat draft", async () => {
  window.history.replaceState({}, "", "/#/projects/project-a");
  const previewCardId = JSON.stringify(["root-task", "conversation", "preview/v2"]);
  const chatWrites: Record<string, unknown>[] = [];
  const adjustmentWrites: { path: string; body: unknown }[] = [];
  const goalMessageWrites: string[] = [];
  const chat = {
    version: 1 as const,
    after: 4,
    messages: [
      {
        id: "delegate-question",
        projectId: project.id,
        actorId: "admin",
        roleId: "root",
        roleName: "root",
        createdAt: "2025-12-01T12:00:00.000Z",
        kind: "role_question",
        text: "整理年报要点。",
      },
      {
        id: "delegate-reply",
        projectId: project.id,
        actorId: "root",
        roleId: "root",
        roleName: "root",
        createdAt: "2025-12-01T12:00:01.000Z",
        kind: "role_reply",
        questionId: "delegate-question",
        text: "已建立任务草稿。",
        taskId: "root-task",
        action: { kind: "draft" },
      },
      {
        id: previewCardId,
        projectId: project.id,
        taskId: "root-task",
        actorId: "workbench",
        createdAt: "2025-12-01T12:00:02.000Z",
        kind: "workbench",
        text: "已生成拆分预览。确认启动前不会派发任何岗位。",
        action: { kind: "preview", planVersionId: "v2" },
      },
      {
        id: "suggestion-reply",
        projectId: project.id,
        actorId: "root",
        roleId: "root",
        roleName: "root",
        createdAt: "2025-12-01T12:00:03.000Z",
        kind: "role_reply",
        questionId: "suggestion-question",
        text: "逐任务建议，请逐项确认。",
        action: {
          kind: "suggestions",
          items: [
            {
              taskId: "root-task",
              stepId: "research",
              target: "改用公开年报",
              source: "本次讨论",
            },
            { taskId: "other-task", target: "同样改用公开年报", source: "待核查" },
          ],
        },
      },
    ],
  };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = String(input);
    if (init?.method === "POST") {
      if (path.endsWith("/chat")) {
        const input = JSON.parse(String(init.body)) as { text?: string };
        chatWrites.push(input);
        // The follow-up answer updates the draft constraint in place (server-side).
        if (input.text === "验收标准改成附数据来源。") {
          chat.messages.push(
            {
              id: "follow-up-question",
              projectId: project.id,
              actorId: "admin",
              roleId: "root",
              roleName: "root",
              createdAt: "2025-12-01T12:01:00.000Z",
              kind: "role_question",
              text: input.text!,
            },
            {
              id: "follow-up-reply",
              projectId: project.id,
              actorId: "root",
              roleId: "root",
              roleName: "root",
              createdAt: "2025-12-01T12:01:01.000Z",
              kind: "role_reply",
              questionId: "follow-up-question",
              text: "已更新任务草稿：验收标准改为附数据来源。确认拆分预览前不会派发任何岗位。",
              taskId: "root-task",
              action: { kind: "draft" },
            },
          );
        }
        return Response.json({ messageId: "m1" }, { status: 202 });
      }
      if (path.endsWith("/messages")) goalMessageWrites.push(path);
      adjustmentWrites.push({ path, body: JSON.parse(String(init.body)) });
      return Response.json({ taskId: "root-task" }, { status: 202 });
    }
    if (path === "/api/workbench/teams/team-a/organization")
      return Response.json({
        organization: {
          rootNodeId: "root",
          nodes: [
            {
              id: "root",
              name: "root",
              type: "role",
              parentIds: [],
              responsibility: "",
              assignee: { kind: "agent", instanceId: "instance-1" },
              prompt: "",
              tools: null,
              tokenLimit: null,
              models: ["model-1"],
              reviewRules: [],
            },
          ],
        },
      });
    if (path === "/api/workbench/projects/project-a/goals/root-task")
      return Response.json({
        taskId: "root-task",
        projectId: project.id,
        goal: "整理年报要点",
        status: "draft",
        draft: {
          goal: "整理年报要点",
          deliverable: "管理层要点清单",
          acceptance: "覆盖全部章节",
        },
        message: "",
        result: null,
        steps: [
          {
            id: "research",
            nodeId: "leaf",
            input: "Research",
            dependsOn: [],
            expectedOutput: "Evidence",
            attempt: 2,
            status: "failed",
          },
        ],
        execution: {
          executorName: "workbench-root-goal",
          executorVersion: 1,
          workflowVersionId: "v2",
        },
      });
    if (path === "/api/workbench/projects/project-a/chat") return Response.json(chat);
    if (path === "/api/workbench/projects/project-a/chat?after=0")
      return Response.json({ version: 1, messages: [] });
    if (path === "/api/workbench/projects/project-a/chat?after=4")
      return Response.json({
        version: 1,
        after: 6,
        messages: chat.messages.filter(({ id }) => id.startsWith("follow-up-")),
      });
    if (path === "/api/workbench/projects/project-a/activity")
      return Response.json({ tasks: [], workflows: [] });
    if (path === "/api/workbench/projects/project-a") return Response.json(project);
    if (path === "/api/workbench/projects") return Response.json({ projects: [project] });
    if (path === "/api/workbench/summary")
      return Response.json({ teams: 1, projects: 1, tasks: 0 });
    if (path === "/api/workbench/teams")
      return Response.json({ teams: [{ id: "team-a", name: "研究团队" }] });
    throw new Error(`Unexpected request ${path}`);
  });
  await using screen = await render(<ProductApp />);
  // The chat-created draft links back to its task (story 12).
  const draftLink = screen
    .getByRole("listitem")
    .filter({ hasText: "已建立任务草稿" })
    .getByRole("link", { name: "查看任务" })
    .element() as HTMLAnchorElement;
  expect(draftLink.hash).toBe("#/projects/project-a/goals/root-task");
  // The preview card cannot start work; it only links to the task's full plan.
  const composer = screen.getByRole("textbox", { name: "发给root" });
  await expect.element(composer).toBeVisible();
  expect(screen.getByRole("button", { name: "确认启动" }).elements()).toHaveLength(0);
  expect(
    (screen.getByRole("link", { name: "查看完整计划" }).element() as HTMLAnchorElement).hash,
  ).toBe("#/projects/project-a/goals/root-task");
  await userEvent.click(screen.getByRole("button", { name: "回复预览" }));
  await userEvent.fill(screen.getByRole("textbox", { name: "回复预览" }), "确认启动");
  await userEvent.click(screen.getByRole("button", { name: "发送回复" }));
  await expect.poll(() => chatWrites).toHaveLength(1);
  expect(chatWrites[0]).toMatchObject({
    kind: "question",
    roleId: "root",
    text: "确认启动",
    replyTo: previewCardId,
  });
  // A historical suggestion card stays readable: targets and sources are shown.
  const suggestions = page
    .getByRole("list", { name: "项目群聊记录" })
    .getByRole("list")
    .filter({ hasText: "待核查" });
  await expect.element(suggestions).toBeVisible();
  await expect.element(suggestions.getByText(/改用公开年报/).first()).toBeVisible();
  await expect.element(suggestions.getByText(/待核查/).first()).toBeVisible();
  // But project chat offers no write affordance: direct adjustment belongs to the task.
  expect(suggestions.getByRole("button", { name: "确认修改" }).elements()).toHaveLength(0);
  expect(adjustmentWrites).toEqual([]);
  expect(chatWrites).toHaveLength(1);
  window.history.replaceState({}, "", "/");
  sessionStorage.clear();
});

it("edits a draft constraint from the draft route through the anchored router queue", async () => {
  window.history.replaceState({}, "", "/#/projects/project-a/goals/root-task");
  const chatWrites: Record<string, unknown>[] = [];
  const goalMessageWrites: string[] = [];
  const workerWrites: string[] = [];
  const chat = {
    version: 1 as const,
    after: 2,
    messages: [
      {
        id: "draft-question",
        projectId: project.id,
        actorId: "admin",
        roleId: "root",
        roleName: "root",
        createdAt: "2025-12-01T12:00:00.000Z",
        kind: "role_question",
        text: "把年报要点整理成清单。",
      },
      {
        id: "draft-reply",
        projectId: project.id,
        actorId: "root",
        roleId: "root",
        roleName: "root",
        createdAt: "2025-12-01T12:00:01.000Z",
        kind: "role_reply",
        questionId: "draft-question",
        text: "已建立任务草稿。",
        taskId: "root-task",
        action: { kind: "draft" },
      },
    ],
  };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = String(input);
    if (init?.method === "POST") {
      if (path.endsWith("/chat")) {
        const input = JSON.parse(String(init.body)) as { text?: string };
        chatWrites.push(input);
        if (input.text === "验收标准改成附数据来源。") {
          chat.messages.push(
            {
              id: "follow-up-question",
              projectId: project.id,
              actorId: "admin",
              roleId: "root",
              roleName: "root",
              createdAt: "2025-12-01T12:01:00.000Z",
              kind: "role_question",
              text: input.text!,
            },
            {
              id: "follow-up-reply",
              projectId: project.id,
              actorId: "root",
              roleId: "root",
              roleName: "root",
              createdAt: "2025-12-01T12:01:01.000Z",
              kind: "role_reply",
              questionId: "follow-up-question",
              text: "已更新任务草稿：验收标准改为附数据来源。确认拆分预览前不会派发任何岗位。",
              taskId: "root-task",
              action: { kind: "draft" },
            },
          );
        }
        return Response.json({ messageId: "m1" }, { status: 202 });
      }
      if (path.endsWith("/messages")) goalMessageWrites.push(path);
      workerWrites.push(path);
      return Response.json({ taskId: "root-task" }, { status: 202 });
    }
    if (path === "/api/workbench/teams/team-a/organization")
      return Response.json({
        organization: {
          rootNodeId: "root",
          nodes: [
            {
              id: "root",
              name: "root",
              type: "role",
              parentIds: [],
              responsibility: "",
              assignee: { kind: "agent", instanceId: "instance-1" },
              prompt: "",
              tools: null,
              tokenLimit: null,
              models: ["model-1"],
              reviewRules: [],
            },
          ],
        },
      });
    if (path.endsWith("/goals/root-task") && init?.method !== "POST")
      return Response.json({
        taskId: "root-task",
        projectId: project.id,
        goal: "整理年报要点",
        status: "draft",
        message: "",
        result: null,
        steps: [],
        draft: {
          goal: "整理年报要点",
          deliverable: "管理层要点清单",
          acceptance: "覆盖全部章节",
        },
        conversation: [{ id: "goal", role: "user", actorId: "admin", text: "整理年报要点" }],
      });
    if (path === "/api/workbench/projects/project-a/chat") return Response.json(chat);
    if (path === "/api/workbench/projects/project-a/chat?after=0")
      return Response.json({ version: 1, messages: [] });
    if (path === "/api/workbench/projects/project-a/chat?after=2")
      return Response.json({
        version: 1,
        after: 4,
        messages: chat.messages.filter(({ id }) => id.startsWith("follow-up-")),
      });
    if (path === "/api/workbench/projects/project-a/activity")
      return Response.json({ tasks: [], workflows: [] });
    if (path === "/api/workbench/tasks/root-task/review")
      return Response.json({ version: 1, rules: [] });
    if (path === "/api/workbench/projects/project-a") return Response.json(project);
    if (path === "/api/workbench/projects") return Response.json({ projects: [project] });
    if (path === "/api/workbench/summary")
      return Response.json({ teams: 1, projects: 1, tasks: 0 });
    if (path === "/api/workbench/teams")
      return Response.json({ teams: [{ id: "team-a", name: "研究团队" }] });
    throw new Error(`Unexpected request ${path}`);
  });
  await using screen = await render(<ProductApp />);
  // The draft route's composer anchors the draft explicitly (no plain draft_unplanned send).
  const composer = screen.getByRole("textbox", { name: /发给/ });
  await expect.element(composer).toBeVisible();
  await userEvent.fill(composer, "验收标准改成附数据来源。");
  await userEvent.click(screen.getByRole("button", { name: /发送给/ }));
  await expect.poll(() => chatWrites).toHaveLength(1);
  expect(chatWrites[0]).toMatchObject({
    kind: "question",
    roleId: "root",
    task: { taskId: "root-task" },
    text: "验收标准改成附数据来源。",
  });
  // Persisted provenance: the follow-up reply keeps the draft link and the change.
  await expect.element(screen.getByText("验收标准改为附数据来源", { exact: false })).toBeVisible();
  const followUpLink = screen
    .getByRole("listitem")
    .filter({ hasText: "已更新任务草稿" })
    .getByRole("link", { name: "查看任务" })
    .element() as HTMLAnchorElement;
  expect(followUpLink.hash).toBe("#/projects/project-a/goals/root-task");
  // No worker: no goal-message sends and no worker endpoints.
  expect(goalMessageWrites).toEqual([]);
  expect(workerWrites).toEqual([]);
  window.history.replaceState({}, "", "/");
  sessionStorage.clear();
});

it("reaches project scope from a task page through the shared router composer", async () => {
  window.history.replaceState({}, "", "/#/projects/project-a/goals/root-task");
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = String(input);
    if (init?.method === "POST" && path.endsWith("/chat"))
      return Response.json({ messageId: "m1" }, { status: 202 });
    if (path === "/api/workbench/teams/team-a/organization")
      return Response.json({
        organization: {
          rootNodeId: "root",
          nodes: [
            {
              id: "root",
              name: "root",
              type: "role",
              parentIds: [],
              responsibility: "",
              assignee: { kind: "agent", instanceId: "instance-1" },
              prompt: "",
              tools: null,
              tokenLimit: null,
              models: ["model-1"],
              reviewRules: [],
            },
          ],
        },
      });
    if (path.endsWith("/goals/root-task"))
      return Response.json({
        taskId: "root-task",
        goal: "研究招聘方案",
        status: "running",
        message: null,
        result: null,
        steps: [],
      });
    if (path === "/api/workbench/projects/project-a/chat")
      return Response.json({ version: 1, after: 0, messages: [] });
    if (path === "/api/workbench/projects/project-a/chat?after=0")
      return Response.json({ version: 1, messages: [] });
    if (path === "/api/workbench/projects/project-a/activity")
      return Response.json({ tasks: [], workflows: [] });
    if (path === "/api/workbench/projects/project-a") return Response.json(project);
    if (path === "/api/workbench/projects") return Response.json({ projects: [project] });
    if (path === "/api/workbench/summary")
      return Response.json({ teams: 1, projects: 1, tasks: 0 });
    if (path === "/api/workbench/teams")
      return Response.json({ teams: [{ id: "team-a", name: "研究团队" }] });
    throw new Error(`Unexpected request ${path}`);
  });
  await using screen = await render(<ProductApp />);
  // One router composer: switch its scope to the project from the task page.
  await userEvent.click(screen.getByRole("button", { name: "项目群聊" }));
  await expect.element(screen.getByRole("textbox", { name: "发给root" })).toBeVisible();
  await expect.element(screen.getByRole("textbox", { name: "发给根节点" })).not.toBeInTheDocument();
  // Switching back restores the task scope composer.
  await userEvent.click(screen.getByRole("button", { name: "项目群聊" }));
  await expect.element(screen.getByRole("textbox", { name: "发给根节点" })).toBeVisible();
  window.history.replaceState({}, "", "/");
  sessionStorage.clear();
});

it("offers an unsent draft from another scope instead of dropping it when the page changes", async () => {
  window.history.replaceState({}, "", "/#/projects/project-a/goals/task-a");
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = String(input);
    if (init?.method === "POST" && path.endsWith("/messages"))
      return new Response(null, { status: 204 });
    if (path.endsWith("/goals/task-a") || path.endsWith("/goals/task-b"))
      return Response.json({
        taskId: path.endsWith("/goals/task-a") ? "task-a" : "task-b",
        goal: path.endsWith("/goals/task-a") ? "任务甲" : "任务乙",
        status: "waiting_input",
        message: path.endsWith("/goals/task-a") ? "任务甲的问题" : "任务乙的问题",
        result: null,
        steps: [],
      });
    if (path === "/api/workbench/projects/project-a/chat")
      return Response.json({ version: 1, after: 0, messages: [] });
    if (path === "/api/workbench/projects/project-a/chat?after=0")
      return Response.json({ version: 1, messages: [] });
    if (path === "/api/workbench/projects/project-a/activity")
      return Response.json({ tasks: [], workflows: [] });
    if (path === "/api/workbench/projects/project-a") return Response.json(project);
    if (path === "/api/workbench/projects") return Response.json({ projects: [project] });
    if (path === "/api/workbench/summary")
      return Response.json({ teams: 1, projects: 1, tasks: 0 });
    if (path === "/api/workbench/teams")
      return Response.json({ teams: [{ id: "team-a", name: "研究团队" }] });
    throw new Error(`Unexpected request ${path}`);
  });
  await using screen = await render(<ProductApp />);
  await expect.element(screen.getByText("任务甲的问题", { exact: true })).toBeVisible();
  await userEvent.type(screen.getByRole("textbox", { name: "发给根节点" }), "A 的草稿");
  window.location.hash = "#/projects/project-a/goals/task-b";
  await expect.element(screen.getByText("任务乙的问题", { exact: true })).toBeVisible();
  const composer = screen.getByRole("textbox", { name: "发给根节点" });
  await expect.element(composer).toHaveValue("");
  await expect.element(screen.getByText(/有一条来自其他范围的未发送草稿/)).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "移到当前页面" }));
  await expect.element(composer).toHaveValue("A 的草稿");
  window.location.hash = "#/projects/project-a/goals/task-a";
  await expect.element(screen.getByText("任务甲的问题", { exact: true })).toBeVisible();
  window.location.hash = "#/projects/project-a/goals/task-b";
  await expect.element(screen.getByText("任务乙的问题", { exact: true })).toBeVisible();
  await expect.element(composer).toHaveValue("A 的草稿");
  await expect.element(screen.getByText(/有一条来自其他范围的未发送草稿/)).not.toBeInTheDocument();
  window.history.replaceState({}, "", "/");
  sessionStorage.clear();
});
