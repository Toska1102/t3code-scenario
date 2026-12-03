import { act } from "react";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { renderDom } from "../../test/renderDom";
import { ProductApp } from "./ProductApp";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  window.history.replaceState({}, "", "/");
  sessionStorage.clear();
});

it("handles exact open root reviews and reloads only persisted root-user conversation", async () => {
  window.history.replaceState({}, "", "/#/projects/project-a/goals/review-goal");
  const requests: Record<string, unknown>[] = [];
  const records = ["review/evidence/root/sources", "review/evidence/root/quality"].map(
    (stepId) => ({
      taskId: "review-goal",
      stepId,
      attempt: 2,
      status: "open",
      outputAttempts: { evidence: 2 },
      assignedReviewerId: "owner",
    }),
  );
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = String(input);
    if (path === "/api/workbench/reviews/decide") {
      const body = JSON.parse(String(init?.body));
      requests.push(body);
      if (requests.length === 1) throw new TypeError("Connection lost");
      Object.assign(
        records.find((record) => record.stepId === body.stepId)!,
        {
          status: body.decision === "approve" ? "approved" : "returned",
          decidedByActorId: "actual-admin",
          reason: body.reason,
        },
      );
      return Response.json({ review: records.find((record) => record.stepId === body.stepId) });
    }
    if (path === "/api/workbench/tasks/review-goal/review")
      return Response.json({
        currentUserId: "actual-admin",
        task: {
          task: {
            taskId: "review-goal",
            steps: [
              { stepId: "source", dependsOn: [], executor: "采集岗" },
              { stepId: "evidence", dependsOn: ["source"], executor: "研究岗" },
              { stepId: "independent", dependsOn: [], executor: "并行岗位" },
              ...records.map((record) => ({
                stepId: record.stepId,
                dependsOn: ["evidence"],
                executor: "人工评审",
                reviewerId: "owner",
              })),
            ],
          },
          stepRuns: Object.fromEntries([
            ["source", { stepId: "source", status: "succeeded", attempt: 1 }],
            ["evidence", { stepId: "evidence", status: "succeeded", attempt: 2 }],
            ["independent", { stepId: "independent", status: "succeeded", attempt: 1 }],
            ...records.map((record) => [
              record.stepId,
              {
                stepId: record.stepId,
                status: record.status === "open" ? "waitingReview" : record.status,
                attempt: 2,
              },
            ]),
          ]),
          reviews: records,
          version: 1,
        },
      });
    if (path.endsWith("/goals/review-goal"))
      return Response.json({
        taskId: "review-goal",
        goal: "原始目标",
        status: "waiting_review",
        message: "等待评审",
        result: null,
        conversation: [
          {
            id: "goal",
            role: "user",
            text: "原始目标",
            actorId: "original-author",
            materialIds: ["wbmat-original"],
          },
          { id: "question", role: "assistant", text: "请补充地区", actorId: "root" },
          {
            id: "answer",
            role: "user",
            text: "上海",
            actorId: "answer-author",
            materialIds: ["wbmat-answer"],
          },
        ],
        steps: [
          { id: "evidence", attempt: 2, status: "succeeded", output: "Internal leaf output" },
        ],
      });
    return Response.json({
      id: "project-a",
      name: "研究项目",
      teamId: "team-a",
      workDirectory: null,
    });
  });
  {
    await using screen = await renderDom(<ProductApp />);
    const region = () =>
      screen.container.querySelector<HTMLElement>(`[aria-label="评审 ${records[0]!.stepId}"]`)!;
    await vi.waitFor(() => expect(region()).not.toBeNull());
    expect(region().textContent).toContain("actual-admin");
    expect(region().querySelector('[aria-label="待审产出"]')?.textContent).toContain(
      "Internal leaf output",
    );
    expect(region().textContent).toContain("代办");
    const approve = () => region().querySelector<HTMLButtonElement>("button")!;
    await act(() => approve().click());
    await vi.waitFor(() =>
      expect(region().querySelector('[role="alert"]')?.textContent).toContain("Connection lost"),
    );
    await act(() => approve().click());
    await vi.waitFor(() =>
      expect(screen.container.querySelector('[aria-label="评审历史"]')?.textContent).toContain(
        "已通过",
      ),
    );
    const second = screen.container.querySelector<HTMLElement>(
      `[aria-label="评审 ${records[1]!.stepId}"]`,
    )!;
    const textarea = second.querySelector("textarea")!;
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        textarea,
        "补充来源",
      );
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(() => {
      const select = second.querySelector("select")!;
      expect([...select.options].map((option) => option.value)).toEqual(["", "source", "evidence"]);
      select.value = "source";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(second.querySelector(".review-impact")?.textContent).toContain("evidence");
    expect(second.querySelector(".review-impact")?.textContent).toContain(records[1]!.stepId);
    await act(() => second.querySelectorAll<HTMLButtonElement>("button")[1]!.click());
    await vi.waitFor(() =>
      expect(screen.container.querySelector('[aria-label="评审历史"]')?.textContent).toContain(
        "补充来源",
      ),
    );
    expect(requests[0]).toEqual(requests[1]);
    expect(requests[1]).toMatchObject({
      taskId: "review-goal",
      stepId: records[0]!.stepId,
      attempt: 2,
      requestId: expect.any(String),
    });
    expect(requests[2]).toMatchObject({
      stepId: records[1]!.stepId,
      attempt: 2,
      decision: "return",
      returnToStepId: "source",
      requestId: expect.any(String),
    });
    expect(requests.every((request) => !("actorId" in request))).toBe(true);
  }
  await using screen = await renderDom(<ProductApp />);
  const legacy = await vi.waitFor(() => {
    const summary = screen.container.querySelector<HTMLDetailsElement>(".project-chat-legacy");
    expect(summary).not.toBeNull();
    return summary!;
  });
  await act(async () => {
    legacy.open = true;
    legacy.dispatchEvent(new Event("toggle"));
  });
  await vi.waitFor(() =>
    expect(screen.container.querySelector('[aria-label="任务会话记录"]')?.textContent).toContain(
      "上海",
    ),
  );
  const transcript = screen.container.querySelector('[aria-label="任务会话记录"]')!;
  expect(transcript.textContent).toContain("请补充地区");
  expect(transcript.querySelector('[data-actor-id="original-author"]')).not.toBeNull();
  expect(transcript.querySelector('[data-actor-id="answer-author"]')).not.toBeNull();
  expect(transcript.textContent).not.toContain("Internal leaf output");
  const downloads = transcript.querySelectorAll('ul[aria-label="已提交附件"] button');
  expect([...downloads].map((button) => button.textContent)).toEqual([
    "wbmat-original",
    "wbmat-answer",
  ]);
  await vi.waitFor(() =>
    expect(screen.container.querySelector('[aria-label="评审历史"]')?.textContent).toContain(
      "actual-admin",
    ),
  );
  expect(screen.container.querySelector('[aria-label="子任务进度（只读）"] textarea')).toBeNull();
});

it("isolates task drafts and late message responses, retrying only the original root message", async () => {
  window.history.replaceState({}, "", "/#/projects/project-a/goals/task-a");
  const late = Promise.withResolvers<Response>();
  const attempts: { path: string; body: unknown }[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = String(input);
    if (init?.method === "POST") {
      attempts.push({ path, body: JSON.parse(String(init.body)) });
      return attempts.length === 1 ? late.promise : new Response(null, { status: 204 });
    }
    if (path.includes("/goals/")) {
      const taskId = path.endsWith("task-a") ? "task-a" : "task-b";
      return Response.json({
        taskId,
        goal: taskId,
        status: "waiting_input",
        message: `${taskId} 的根节点问题`,
        result: null,
        steps: [],
      });
    }
    return Response.json({
      id: "project-a",
      name: "研究项目",
      teamId: "team-a",
      workDirectory: null,
    });
  });
  await using screen = await renderDom(<ProductApp />);
  await vi.waitFor(() => expect(screen.container.textContent).toContain("task-a 的根节点问题"));
  await fillText(screen.container, "发给根节点", "A 的补充材料");
  await act(() => screen.container.querySelector("form")!.requestSubmit());
  await act(() => {
    window.location.hash = "#/projects/project-a/goals/task-b";
  });
  await vi.waitFor(() => expect(screen.container.textContent).toContain("task-b 的根节点问题"));
  expect(screen.container.querySelector<HTMLTextAreaElement>("textarea")!.value).toBe("");
  await fillText(screen.container, "发给根节点", "B 的草稿");
  await act(() => late.resolve(new Response(null, { status: 204 })));
  expect(screen.container.querySelector<HTMLTextAreaElement>("textarea")!.value).toBe("B 的草稿");
  expect(screen.container.textContent).not.toContain("消息已交给根节点");
  await act(() => {
    window.location.hash = "#/projects/project-a/goals/task-a";
  });
  await vi.waitFor(() => expect(screen.container.textContent).toContain("task-a 的根节点问题"));
  expect(screen.container.querySelector<HTMLTextAreaElement>("textarea")!.value).toBe(
    "A 的补充材料",
  );
  await act(() => screen.container.querySelector("form")!.requestSubmit());
  expect(attempts).toHaveLength(2);
  expect(attempts[0]).toEqual(attempts[1]);
  expect(attempts[1]).toEqual({
    path: "/api/workbench/projects/project-a/goals/task-a/messages",
    body: { text: "A 的补充材料", requestId: expect.any(String) },
  });
});

it("keeps the first-plan review requirement control on the active task", async () => {
  window.history.replaceState({}, "", "/#/projects/project-a/goals/task-a");
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const path = String(input);
    if (path.includes("/goals/")) {
      return Response.json({
        taskId: "task-a",
        goal: "补充招聘地区",
        status: "waiting_input",
        message: "请补充招聘地区。",
        result: null,
        steps: [],
        canEditReviewRequirements: true,
      });
    }
    return Response.json({
      id: "project-a",
      name: "研究项目",
      teamId: "team-a",
      workDirectory: null,
    });
  });
  await using screen = await renderDom(<ProductApp />);
  await vi.waitFor(() => expect(screen.container.textContent).toContain("更改评审要求"));
});

it.each([
  ["planning", "waiting_input"],
  ["failed", "queued"],
])("keeps a typed first-plan draft when the task moves from %s to %s", async (from, to) => {
  window.history.replaceState({}, "", "/#/projects/project-a/goals/task-a");
  let status = from;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const path = String(input);
    if (path.includes("/goals/")) {
      return Response.json({
        taskId: "task-a",
        goal: "补充招聘地区",
        status,
        message: "",
        result: null,
        steps: [],
        ...(status === "waiting_input" ? { canEditReviewRequirements: true } : {}),
      });
    }
    return Response.json({
      id: "project-a",
      name: "研究项目",
      teamId: "team-a",
      workDirectory: null,
    });
  });
  {
    await using screen = await renderDom(<ProductApp />);
    await vi.waitFor(() =>
      expect(screen.container.querySelector('[aria-label="发给根节点"]')).not.toBeNull(),
    );
    await fillText(screen.container, "发给根节点", "计划中的草稿");
  }
  status = to;
  {
    await using screen = await renderDom(<ProductApp />);
    await vi.waitFor(() =>
      expect(screen.container.querySelector('[aria-label="发给根节点"]')).not.toBeNull(),
    );
    expect(
      (screen.container.querySelector('[aria-label="发给根节点"]') as HTMLTextAreaElement).value,
    ).toBe("计划中的草稿");
  }
});

it("uses the unified composer once review requirements are no longer editable", async () => {
  window.history.replaceState({}, "", "/#/projects/project-a/goals/task-a");
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const path = String(input);
    if (path.includes("/goals/")) {
      return Response.json({
        taskId: "task-a",
        goal: "补充招聘地区",
        status: "waiting_input",
        message: "请补充招聘地区。",
        result: null,
        steps: [],
      });
    }
    return Response.json({
      id: "project-a",
      name: "研究项目",
      teamId: "team-a",
      workDirectory: null,
    });
  });
  await using screen = await renderDom(<ProductApp />);
  await vi.waitFor(() =>
    expect(screen.container.querySelector('[aria-label="发给根节点"]')).not.toBeNull(),
  );
  expect(screen.container.textContent).not.toContain("更改评审要求");
});

it("does not let a late goal receipt navigate away from a different project", async () => {
  window.history.replaceState({}, "", "/#/projects/project-a/assistant");
  const late = Promise.withResolvers<Response>();
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    if (init?.method === "POST") return late.promise;
    const projectId = String(input).endsWith("project-a") ? "project-a" : "project-b";
    return Response.json({ id: projectId, name: projectId, teamId: "team-a", workDirectory: null });
  });
  await using screen = await renderDom(<ProductApp />);
  await vi.waitFor(() => expect(screen.container.querySelector("textarea")).not.toBeNull());
  await fillGoal(screen.container, "A 的目标");
  await act(() => screen.container.querySelector("form")!.requestSubmit());
  await act(() => {
    window.location.hash = "#/projects/project-b/assistant";
  });
  await vi.waitFor(() =>
    expect(screen.container.querySelector("h1")?.textContent).toBe("项目助手 · project-b"),
  );
  await fillGoal(screen.container, "B 的目标");
  await act(() => late.resolve(Response.json({ taskId: "late-task-a" })));
  expect(window.location.hash).toBe("#/projects/project-b/assistant");
  expect(screen.container.querySelector<HTMLTextAreaElement>("textarea")!.value).toBe("B 的目标");
});

it.each([403, 404, 200])(
  "does not expose a root message composer for a denied or mismatched task (%s)",
  async (status) => {
    window.history.replaceState({}, "", "/#/projects/project-a/goals/internal-thread");
    const transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (String(input).includes("/goals/"))
        return Response.json(
          status === 200
            ? {
                taskId: "other-task",
                goal: "别人的目标",
                status: "running",
                message: "私有回复",
                result: null,
                steps: [],
              }
            : { error: { code: "denied", message: "无法访问当前项目的此项任务" } },
          { status },
        );
      return Response.json({
        id: "project-a",
        name: "研究项目",
        teamId: "team-a",
        workDirectory: null,
      });
    });
    await using screen = await renderDom(<ProductApp />);
    await vi.waitFor(() => expect(screen.container.querySelector('[role="alert"]')).not.toBeNull());
    expect(screen.container.querySelector("textarea")).toBeNull();
    expect(screen.container.textContent).not.toContain("私有回复");
    expect(transport.mock.calls.every(([, options]) => options?.method !== "POST")).toBe(true);
  },
);

it("refreshes server progress without overlapping reads and stops polling once delivery is saved", async () => {
  vi.useFakeTimers();
  window.history.replaceState({}, "", "/#/projects/project-a/goals/task-a");
  let reads = 0;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    if (String(input).includes("/goals/")) {
      reads += 1;
      return Response.json({
        taskId: "task-a",
        goal: "实时目标",
        status: reads === 1 ? "running" : "completed",
        message: null,
        result: reads === 1 ? null : "已保存的交付",
        steps: [],
      });
    }
    return Response.json({
      id: "project-a",
      name: "研究项目",
      teamId: "team-a",
      workDirectory: null,
    });
  });
  await using screen = await renderDom(<ProductApp />);
  expect(screen.container.querySelector('[aria-label="任务状态"]')?.textContent).toBe("执行中");
  await act(() => vi.advanceTimersByTimeAsync(4_000));
  expect(screen.container.querySelector('[aria-label="任务状态"]')?.textContent).toBe("已完成");
  await act(() => vi.advanceTimersByTimeAsync(12_000));
  expect(reads).toBe(2);
});

async function fillGoal(container: HTMLElement, value: string) {
  await fillText(container, "目标", value);
}

async function fillText(container: HTMLElement, label: string, value: string) {
  const input = container.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${label}"]`)!;
  expect(input).not.toBeNull();
  await act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      input,
      value,
    );
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("shows each first-plan launch step from confirmation to a working agent", async () => {
  vi.useFakeTimers();
  window.history.replaceState({}, "", "/#/projects/project-a/goals/task-a");
  const phases = ["confirmed", "started", "dispatched", "running", undefined];
  let reads = 0;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    if (String(input).includes("/goals/")) {
      const launchProgress = phases[Math.min(reads++, phases.length - 1)];
      return Response.json({
        taskId: "task-a",
        goal: "实时目标",
        status: launchProgress ? "running" : "completed",
        message: null,
        result: null,
        ...(launchProgress && { launchProgress }),
        execution: { executorName: "workbench-root-goal", executorVersion: 1 },
        steps: [],
      });
    }
    return Response.json({
      id: "project-a",
      name: "研究项目",
      teamId: "team-a",
      workDirectory: null,
    });
  });
  await using screen = await renderDom(<ProductApp />);
  const launch = () =>
    [...screen.container.querySelectorAll('[role="status"]')]
      .map((node) => node.textContent)
      .find((text) => /^(已确认|执行已启动|步骤已派发|Agent)/.test(text ?? ""));
  expect(launch()).toBe("已确认，等待启动执行");
  for (const [index, label] of ["执行已启动", "步骤已派发", "Agent 正在执行"].entries()) {
    await act(() => vi.advanceTimersByTimeAsync(4_000));
    expect(launch()).toBe(label);
    expect(reads).toBe(index + 2);
  }
  await act(() => vi.advanceTimersByTimeAsync(4_000));
  expect(screen.container.textContent).not.toContain("Agent 正在执行");
});

it("keeps an uncertain goal submission across remounts and retries the same scoped request", async () => {
  window.history.replaceState({}, "", "/#/projects/project-a/assistant");
  const attempts: unknown[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = String(input);
    if (init?.method === "POST") {
      expect(path).toBe("/api/workbench/projects/project-a/goals");
      attempts.push(JSON.parse(String(init.body)));
      if (attempts.length === 1) throw new TypeError("连接中断");
      return Response.json({ taskId: "task-a" });
    }
    if (path.endsWith("/goals/task-a"))
      return Response.json({
        taskId: "task-a",
        goal: "保留的目标",
        status: "running",
        message: null,
        result: null,
        steps: [],
      });
    return Response.json({
      id: "project-a",
      name: "研究项目",
      teamId: "team-a",
      workDirectory: null,
    });
  });
  {
    await using screen = await renderDom(<ProductApp />);
    await vi.waitFor(() =>
      expect(screen.container.querySelector('textarea[aria-label="目标"]')).not.toBeNull(),
    );
    await fillGoal(screen.container, "保留的目标");
    await act(() => screen.container.querySelector("form")!.requestSubmit());
    await vi.waitFor(() => expect(screen.container.textContent).toContain("连接中断"));
  }
  await using screen = await renderDom(<ProductApp />);
  await vi.waitFor(() =>
    expect(screen.container.querySelector('textarea[aria-label="目标"]')).not.toBeNull(),
  );
  expect(screen.container.querySelector<HTMLTextAreaElement>("textarea")!.value).toBe("保留的目标");
  await act(() => screen.container.querySelector("form")!.requestSubmit());
  await vi.waitFor(() => expect(screen.container.textContent).toContain("任务会话"));
  expect(attempts).toHaveLength(2);
  expect(attempts[0]).toEqual(attempts[1]);
  expect(attempts[0]).toEqual({ goal: "保留的目标", requestId: expect.any(String) });
});

it("opens the pinned goal plan and retries the pending formal result from the result area", async () => {
  window.history.replaceState({}, "", "/#/projects/project-a/goals/task-a?section=results");
  let saved = false;
  const dialogPrototype = HTMLDialogElement.prototype;
  Object.defineProperties(dialogPrototype, {
    showModal: { configurable: true, value() {} },
    close: { configurable: true, value() {} },
  });
  using _dialogMethods = {
    [Symbol.dispose]() {
      Reflect.deleteProperty(dialogPrototype, "showModal");
      Reflect.deleteProperty(dialogPrototype, "close");
    },
  };
  using transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = String(input);
    if (path.endsWith("/goals/task-a/result/retry") && init?.method === "POST") {
      saved = true;
      return Response.json({ taskId: "task-a" }, { status: 202 });
    }
    if (path.endsWith("/goals/task-a/plan?versionId=goal-plan%2Foriginal"))
      return Response.json({
        versionId: "goal-plan/original",
        organizationRevision: 7,
        steps: [
          {
            id: "leaf",
            nodeId: "role",
            input: "原始计划输入",
            dependsOn: [],
            expectedOutput: "报告",
            taskType: "research",
          },
        ],
      });
    if (path.endsWith("/goals/task-a"))
      return Response.json({
        taskId: "task-a",
        goal: "完成研究",
        execution: {
          executorName: "goal",
          executorVersion: 1,
          workflowVersionId: "goal-plan/original",
        },
        status: saved ? "completed" : "pending_delivery",
        message: saved ? "正式报告" : "保存失败",
        result: saved ? { id: "report", text: "正式报告" } : null,
        steps: [],
      });
    if (path.endsWith("/review"))
      return Response.json({ error: { code: "unknown_task" } }, { status: 404 });
    return Response.json({
      id: "project-a",
      name: "研究项目",
      teamId: "team-a",
      workDirectory: null,
    });
  });
  await using screen = await renderDom(<ProductApp />);
  const button = (label: string) =>
    [...screen.container.querySelectorAll("button")].find((entry) => entry.textContent === label);
  await vi.waitFor(() => expect(button("重试保存结果")?.disabled).toBe(false));
  expect(document.activeElement).toBe(
    screen.container.querySelector('section[aria-label="任务结果"]'),
  );
  await act(() => button("查看原始计划")!.click());
  await vi.waitFor(() =>
    expect(
      screen.container.querySelector('dialog[aria-label="原始执行计划（只读）"]')?.textContent,
    ).toContain("原始计划输入"),
  );
  await act(() =>
    screen.container.querySelector<HTMLButtonElement>('dialog button[aria-label="关闭"]')!.click(),
  );
  await act(() => button("重试保存结果")!.click());
  await vi.waitFor(() =>
    expect(screen.container.querySelector('[aria-label="任务状态"]')?.textContent).toBe("已完成"),
  );
  expect(transport.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
});

it.each(["completed", "succeeded"])(
  "keeps progress read-only and requires a saved result before showing %s as complete",
  async (status) => {
    window.history.replaceState({}, "", "/#/projects/project-a/goals/task-a");
    const writes: unknown[] = [];
    let saved = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const path = String(input);
      if (init?.method === "POST") {
        expect(path).toBe("/api/workbench/projects/project-a/goals/task-a/messages");
        writes.push(JSON.parse(String(init.body)));
        saved = true;
        return new Response(null, { status: 204 });
      }
      if (path.endsWith("/goals/task-a"))
        return Response.json({
          taskId: "task-a",
          goal: "完成研究",
          status,
          message: saved ? "交付物已保存" : "正式结果保存失败，请重试保存",
          result: saved ? "正式研究结论" : null,
          steps: [
            {
              stepId: "leaf",
              title: "资料研究",
              status: "succeeded",
              executor: "研究岗",
              dependsOn: [],
            },
          ],
        });
      return Response.json({
        id: "project-a",
        name: "研究项目",
        teamId: "team-a",
        workDirectory: null,
      });
    });
    await using screen = await renderDom(<ProductApp />);
    await vi.waitFor(() => expect(screen.container.textContent).toContain("正式结果保存失败"));
    expect(screen.container.querySelector('[aria-label="任务状态"]')?.textContent).toBe(
      "待保存正式结果",
    );
    const progress = screen.container.querySelector<HTMLElement>(
      '[aria-label="子任务进度（只读）"]',
    )!;
    expect(progress.textContent).toContain("资料研究");
    expect(progress.querySelector("textarea, input, form")).toBeNull();
    expect(
      [...progress.querySelectorAll("button")].map((button) => button.getAttribute("aria-label")),
    ).toEqual(["查看资料研究"]);
    expect(writes).toHaveLength(0);
    await fillText(screen.container, "发给根节点", "请重试保存正式结果，保留有效产出");
    await act(() => screen.container.querySelector("form")!.requestSubmit());
    await vi.waitFor(() =>
      expect(screen.container.querySelector('[aria-label="任务状态"]')?.textContent).toBe("已完成"),
    );
    expect(screen.container.querySelector('[aria-label="任务结果"]')?.textContent).toContain(
      "下载结果",
    );
    expect(screen.container.textContent).not.toContain("正式研究结论");
    expect(writes).toEqual([
      { text: "请重试保存正式结果，保留有效产出", requestId: expect.any(String) },
    ]);
  },
);

it("preserves a confirmed task receipt when returning to its project", async () => {
  window.history.replaceState({}, "", "/#/projects/project-a/assistant");
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    if (init?.method === "POST") return Response.json({ taskId: "confirmed-task" });
    if (String(input).endsWith("/goals/confirmed-task"))
      return Response.json({
        taskId: "confirmed-task",
        goal: "分析市场",
        status: "running",
        message: null,
        result: null,
        steps: [],
      });
    return Response.json({
      id: "project-a",
      name: "研究项目",
      teamId: "team-a",
      workDirectory: null,
    });
  });
  await using screen = await renderDom(<ProductApp />);
  await vi.waitFor(() => expect(screen.container.querySelector("textarea")).not.toBeNull());
  await fillGoal(screen.container, "分析市场");
  await act(() => screen.container.querySelector("form")!.requestSubmit());
  await vi.waitFor(() => expect(screen.container.textContent).toContain("任务会话"));
  await act(() => {
    window.location.hash = "#/projects/project-a/assistant";
  });
  await vi.waitFor(() => expect(screen.container.querySelector("textarea")).not.toBeNull());
  expect(
    screen.container.querySelector<HTMLAnchorElement>('[aria-label="最近提交的目标任务"]')?.hash,
  ).toBe("#/projects/project-a/goals/confirmed-task");
});
