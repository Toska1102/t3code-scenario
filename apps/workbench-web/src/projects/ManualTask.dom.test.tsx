import { getByRole } from "@testing-library/dom";
import { act } from "react";
import { expect, it, vi } from "vite-plus/test";

import { renderDom } from "../../test/renderDom";
import type { TaskDetailSnapshot } from "../workbench/task-detail/domain";
import { fetchManualReviewOutput } from "../tasks/workbenchReviewClient";
import { ProductApp } from "./ProductApp";

it("accepts a pending manual review output so the task can poll again", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(null)));
  expect(
    await fetchManualReviewOutput(
      "project-a",
      "manual-2",
      "review/draft",
      1,
      new AbortController().signal,
    ),
  ).toBeNull();
});

const task = {
  taskId: "manual-2",
  title: "审核简历 #2",
  status: "running",
  workflowVersion: "hiring/v2",
  completedSteps: 0,
  totalSteps: 1,
  agentTrail: { available: false, reason: "尚无活动" },
  graph: {
    steps: [{ id: "draft", title: "初审", agentName: "Codex", status: "running" }],
    edges: [],
  },
  activities: [],
  conversations: [
    { label: "步骤记录", scope: { taskId: "manual-2", kind: "step-thread", stepId: "draft" } },
  ],
};

it("mounts the real task detail with scoped reads, read-only history and event resync without redispatch", async () => {
  window.history.replaceState({}, "", "/#/projects/project-a/tasks/manual-2");
  let status: TaskDetailSnapshot["status"] = "paused";
  let reads = 0;
  let historyReads = 0;
  let events: ReadableStreamDefaultController<Uint8Array> | undefined;
  let closed = false;
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: {
      configurable: true,
      value(this: HTMLDialogElement) {
        this.open = true;
      },
    },
    close: {
      configurable: true,
      value(this: HTMLDialogElement) {
        this.open = false;
      },
    },
  });
  using _dialogMethods = {
    [Symbol.dispose]() {
      Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
      Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
    },
  };
  using transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const path = String(input);
    if (path === "/api/workbench/projects/project-a")
      return Response.json({
        id: "project-a",
        name: "招聘",
        teamId: "team-b",
        workDirectory: "/work",
      });
    if (path === "/api/workbench/teams")
      return Response.json({
        teams: [
          { id: "team-a", name: "原团队" },
          { id: "team-b", name: "新团队" },
        ],
      });
    if (path.endsWith("/teams/team-a/organization"))
      return Response.json({
        revision: 1,
        team: { name: "原团队", description: "" },
        organization: { rootNodeId: "root", nodes: [] },
      });
    if (path === "/api/workbench/projects/project-a/activity")
      return Response.json({
        tasks: [
          { kind: "manual", id: task.taskId, title: task.title, status: "launched" },
          { kind: "goal", id: "goal-other", title: "历史目标", status: "completed" },
        ],
        workflows: [],
      });
    if (path === "/api/workbench/projects/project-a/tasks/manual-2") {
      reads += 1;
      return Response.json({ ...task, status });
    }
    if (path === "/api/workbench/projects/project-a/tasks") return Response.json([task]);
    if (path.endsWith("/workflow-version"))
      return Response.json({
        workflowVersionId: "hiring/v2",
        projectId: "project-a",
        teamId: "team-a",
        steps: [],
      });
    if (path.endsWith("/goals/goal-other"))
      return Response.json({
        taskId: "goal-other",
        teamId: "team-a",
        goal: "历史目标",
        status: "completed",
        message: "已完成",
        result: { id: "r1", text: "目标结果" },
        steps: [],
      });
    if (path.endsWith("/execution/result")) return Response.json(null);
    if (path.endsWith("/result")) return Response.json({ taskStatus: "running" });
    if (path.endsWith("/review"))
      return Response.json({ error: { code: "unknown_task" } }, { status: 404 });
    if (path.includes("/messages?")) {
      historyReads += 1;
      return Response.json({
        messages: [
          { id: "message-1", role: "assistant", text: `初审记录 ${historyReads}`, status: "sent" },
        ],
        nextCursor: path.includes("afterPosition=")
          ? null
          : { stepIndex: 0, afterPosition: 99, binding: "thread" },
      });
    }
    if (path.endsWith("/events"))
      return new Response(
        new ReadableStream({
          start(controller) {
            events = controller;
          },
          cancel() {
            closed = true;
          },
        }),
      );
    throw new Error(`Unexpected request ${path}`);
  });
  {
    await using screen = await renderDom(
      <ProductApp
        mounts={{
          loadOrganizationReferences: async () => ({ people: [], agentInstances: [] }),
        }}
      />,
    );
    await vi.waitFor(() =>
      expect(screen.container.querySelector("h1")?.textContent).toBe("审核简历"),
    );
    const taskStatus = () => screen.container.querySelector(".task-title .task-status-badge");
    expect(taskStatus()?.textContent).toBe("已暂停 · 0 / 1 步完成");
    expect(
      screen.container.querySelector('[data-task-id="manual-2"] .task-status-badge')?.textContent,
    ).toBe("已暂停");
    await vi.waitFor(() =>
      expect(screen.container.textContent).toContain("任务已暂停，尚未取得正式结果。"),
    );
    await vi.waitFor(() => expect(screen.container.textContent).toContain("初审记录 1"));
    expect(screen.container.querySelector("textarea")).toBeNull();
    expect(screen.container.querySelectorAll("header")).toHaveLength(1);
    expect(getByRole(screen.container, "region", { name: "项目群聊" })).toBeDefined();
    expect(screen.container.textContent).not.toContain("建立时间");
    expect(
      screen.container.querySelector(
        'a[href="#/projects/project-a/workflows/hiring/versions/2/dispatch?fromVersion=2&fromTask=manual-2"]',
      ),
    ).toBeNull();
    expect(screen.container.textContent).toContain("手动派发");
    const resync = async () => {
      await act(() => events!.enqueue(new TextEncoder().encode("event: resync\ndata: {}\n\n")));
    };
    const before = reads;
    status = "running";
    await resync();
    await vi.waitFor(() => expect(taskStatus()?.textContent).toBe("执行中 · 0 / 1 步完成"));
    expect(reads).toBeGreaterThan(before);
    await vi.waitFor(() => expect(historyReads).toBeGreaterThan(1));
    expect(transport.mock.calls.some(([path]) => String(path).includes("afterPosition="))).toBe(
      false,
    );
    const next = [...screen.container.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent === "后续记录",
    );
    await act(() => next!.click());
    await vi.waitFor(() =>
      expect(transport.mock.calls.some(([path]) => String(path).includes("afterPosition=99"))).toBe(
        true,
      ),
    );
    const beforeNextRefresh = historyReads;
    status = "failed";
    await resync();
    await vi.waitFor(() => expect(taskStatus()?.textContent).toBe("失败 · 0 / 1 步完成"));
    await vi.waitFor(() => expect(historyReads).toBeGreaterThan(beforeNextRefresh));
    expect(
      String(
        transport.mock.calls.filter(([path]) => String(path).includes("/messages?")).at(-1)?.[0],
      ),
    ).toContain("afterPosition=99");
    expect(transport.mock.calls.some(([path]) => String(path).includes("/goals/"))).toBe(false);
    // Organization and project settings leave the task rails; both stay reachable
    // from their own management pages.
    expect(
      Array.from(screen.container.querySelectorAll("button")).some(
        (button) => button.textContent?.trim() === "组织架构",
      ),
    ).toBe(false);
    expect(
      Array.from(screen.container.querySelectorAll("button")).some(
        (button) => button.textContent?.trim() === "项目设置",
      ),
    ).toBe(false);
    await act(() =>
      screen.container.querySelector<HTMLButtonElement>('[data-task-id="goal-other"]')!.click(),
    );
    await vi.waitFor(() => expect(screen.container.textContent).toContain("预览结果"));
    await act(() =>
      screen.container.querySelector<HTMLButtonElement>('[data-task-id="manual-2"]')!.click(),
    );
    await vi.waitFor(() =>
      expect(screen.container.querySelector("h1")?.textContent).toBe("审核简历"),
    );
    expect(
      transport.mock.calls.some(([path]) => String(path).includes("/teams/team-b/organization")),
    ).toBe(false);
    expect(transport.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(0);
  }
  await vi.waitFor(() => expect(closed).toBe(true));
});

it("collapses and reopens the manual task rails without duplicating the back control", async () => {
  window.history.replaceState({}, "", "/#/projects/project-a/tasks/manual-2");
  using _transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const path = String(input);
    if (path === "/api/workbench/projects/project-a")
      return Response.json({
        id: "project-a",
        name: "招聘",
        teamId: "team-a",
        workDirectory: "/work",
      });
    if (path === "/api/workbench/teams")
      return Response.json({ teams: [{ id: "team-a", name: "原团队" }] });
    if (path === "/api/workbench/projects/project-a/activity")
      return Response.json({
        tasks: [{ kind: "manual", id: task.taskId, title: task.title, status: "launched" }],
        workflows: [],
      });
    if (path === "/api/workbench/projects/project-a/tasks/manual-2")
      return Response.json({ ...task, status: "running" });
    if (path.endsWith("/workflow-version"))
      return Response.json({
        workflowVersionId: "hiring/v2",
        projectId: "project-a",
        teamId: "team-a",
        steps: [],
      });
    if (path.endsWith("/step-details")) return Response.json({ attempt: 1 });
    if (path.includes("/steps/")) return Response.json({ activities: [], trail: null });
    if (path.endsWith("/goals/goal-other")) throw new Error("goal read must not happen");
    return Response.json({});
  });
  await using screen = await renderDom(<ProductApp />);
  await vi.waitFor(() => expect(screen.container.querySelector(".task-sidebar")).not.toBeNull());
  const buttons = () =>
    Array.from(screen.container.querySelectorAll("button")).map((b) => b.textContent?.trim());
  // One back control on the manual task page, not the old duplicate pair.
  expect(
    Array.from(screen.container.querySelectorAll("button")).filter(
      (button) => button.textContent?.trim() === "返回项目",
    ),
  ).toHaveLength(1);
  const sidebar = screen.container.querySelector(".task-sidebar")!;
  const collapse = getByRole(sidebar as HTMLElement, "button", { name: "收起左栏" });
  await act(() => collapse.click());
  // Collapsed keeps the rail mounted (its panels return on reopen) and offers the same-side way in.
  await vi.waitFor(() => expect(sidebar.classList.contains("task-rail-collapsed")).toBe(true));
  expect(sidebar.querySelector(".task-sidebar-body")?.hasAttribute("hidden")).toBe(true);
  const reopen = getByRole(sidebar as HTMLElement, "button", { name: "展开左栏" });
  await act(() => reopen.click());
  await vi.waitFor(() => expect(sidebar.classList.contains("task-rail-collapsed")).toBe(false));
  expect(getByRole(sidebar as HTMLElement, "heading", { name: "团队管理" })).toBeTruthy();
  expect(buttons()).not.toContain("组织架构");
  expect(buttons()).not.toContain("项目设置");
  window.history.replaceState({}, "", "/workbench");
});

it("mounts the manual root composer, keeps leaf history read-only and scopes a late send", async () => {
  window.history.replaceState({}, "", "/#/projects/project-a/tasks/manual-2");
  const late = Promise.withResolvers<Response>();
  const sends: { path: string; body: unknown }[] = [];
  const testedScopes = ["manual-2", "manual-3"];
  using _drafts = {
    [Symbol.dispose]() {
      for (const key of Object.keys(sessionStorage)) {
        if (key.startsWith("workbench:root-draft:") && testedScopes.some((id) => key.includes(id)))
          sessionStorage.removeItem(key);
      }
    },
  };
  using _transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = String(input);
    const taskId = path.includes("manual-3") ? "manual-3" : "manual-2";
    if (init?.method === "POST") {
      sends.push({ path, body: JSON.parse(String(init.body)) });
      return sends.length === 1 ? late.promise : Response.json({ taskId }, { status: 202 });
    }
    if (path.endsWith("/projects/project-a"))
      return Response.json({ id: "project-a", name: "招聘", teamId: null, workDirectory: null });
    if (path.endsWith(`/tasks/${taskId}`))
      return Response.json({
        ...task,
        taskId,
        conversations: [
          { label: "根节点会话", scope: { taskId, kind: "project-assistant", stepId: null } },
          { label: "步骤记录", scope: { taskId, kind: "step-thread", stepId: "draft" } },
        ],
      });
    if (path.endsWith("/root-conversation"))
      return Response.json({
        taskId,
        replyPending: false,
        conversation: [
          {
            id: "root-question",
            role: "assistant",
            actorId: "root",
            text: `${taskId} 的根节点问题`,
          },
        ],
      });
    if (path.endsWith("/activity")) return Response.json({ tasks: [], workflows: [] });
    if (path.endsWith("/workflow-version"))
      return Response.json({
        workflowVersionId: "hiring/v2",
        projectId: "project-a",
        teamId: "team-a",
        steps: [],
      });
    if (path.endsWith("/execution/result")) return Response.json(null);
    if (path.endsWith("/result")) return Response.json({ taskStatus: "running" });
    if (path.endsWith("/review"))
      return Response.json({ error: { code: "unknown_task" } }, { status: 404 });
    if (path.includes("/messages?kind=step-thread&stepId=draft"))
      return Response.json({
        messages: [{ id: "leaf-reply", role: "assistant", text: "步骤内部记录", status: "sent" }],
        nextCursor: null,
      });
    if (path.endsWith("/events")) return new Response(new ReadableStream());
    throw new Error(`Unexpected request ${path}`);
  });
  await using screen = await renderDom(<ProductApp />);
  const textarea = () =>
    screen.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="发给根节点"]');
  const fill = (value: string) =>
    act(() => {
      const input = textarea()!;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        input,
        value,
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  await vi.waitFor(() => expect(screen.container.textContent).toContain("manual-2 的根节点问题"));
  await fill("任务二的补充材料");
  const select = screen.container.querySelector<HTMLSelectElement>(
    'select[aria-label="切换会话"]',
  )!;
  await act(() => {
    select.selectedIndex = 1;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await vi.waitFor(() => expect(screen.container.textContent).toContain("步骤内部记录"));
  expect(textarea()).toBeNull();
  await act(() => {
    select.selectedIndex = 0;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await vi.waitFor(() => expect(textarea()?.value).toBe("任务二的补充材料"));
  await act(() => textarea()!.form!.requestSubmit());
  await act(() => {
    window.location.hash = "#/projects/project-a/tasks/manual-3";
  });
  await vi.waitFor(() => expect(screen.container.textContent).toContain("manual-3 的根节点问题"));
  expect(textarea()?.value).toBe("");
  await fill("任务三的草稿");
  await act(() => late.resolve(Response.json({ taskId: "manual-2" }, { status: 202 })));
  expect(textarea()?.value).toBe("任务三的草稿");
  expect(screen.container.textContent).not.toContain("消息已交给根节点");
  await act(() => {
    window.location.hash = "#/projects/project-a/tasks/manual-2";
  });
  await vi.waitFor(() => expect(textarea()?.value).toBe("任务二的补充材料"));
  await act(() => textarea()!.form!.requestSubmit());
  expect(sends).toHaveLength(2);
  expect(sends[0]).toEqual(sends[1]);
  expect(sends[0]).toEqual({
    path: "/api/workbench/projects/project-a/tasks/manual-2/root-conversation/messages",
    body: { text: "任务二的补充材料", requestId: expect.any(String) },
  });
});

it("keeps older root-goal task links usable after an authoritative manual-task 404", async () => {
  window.history.replaceState({}, "", "/#/projects/project-a/tasks/old-goal");
  using _transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const path = String(input);
    if (path.endsWith("/tasks/old-goal"))
      return Response.json({ error: { message: "Not found" } }, { status: 404 });
    if (path.endsWith("/goals/old-goal"))
      return Response.json({
        taskId: "old-goal",
        goal: "历史目标",
        status: "waiting_input",
        message: "请补充信息",
        result: null,
        steps: [],
      });
    if (path.endsWith("/review"))
      return Response.json({ error: { code: "unknown_task" } }, { status: 404 });
    if (path.endsWith("/projects/project-a"))
      return Response.json({ id: "project-a", name: "招聘", teamId: null, workDirectory: null });
    throw new Error(`Unexpected request ${path}`);
  });
  await using screen = await renderDom(<ProductApp />);
  await vi.waitFor(() => expect(screen.container.textContent).toContain("历史目标"));
  expect(screen.container.querySelector("textarea")).not.toBeNull();
  expect(window.location.hash).toBe("#/projects/project-a/tasks/old-goal");
});

it.each([401, 403, 503])(
  "does not reinterpret an unavailable manual task as a goal (%s)",
  async (status) => {
    window.history.replaceState({}, "", "/#/projects/project-a/tasks/denied");
    using transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (String(input).endsWith("/projects/project-a"))
        return Response.json({ id: "project-a", name: "招聘", teamId: null, workDirectory: null });
      return Response.json({ error: { message: "任务不可读取" } }, { status });
    });
    await using screen = await renderDom(<ProductApp />);
    await vi.waitFor(() => expect(screen.container.textContent).toContain("任务不可读取"));
    expect(transport.mock.calls.some(([path]) => String(path).includes("/goals/"))).toBe(false);
    expect(screen.container.querySelector("textarea")).toBeNull();
  },
);

it("keeps an uncertain review decision retryable while refreshing the mounted manual task", async () => {
  window.history.replaceState(
    {},
    "",
    "/#/projects/project-a/tasks/manual-2?section=review&step=draft&attempt=1",
  );
  const decisions: unknown[] = [];
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: { configurable: true, value() {} },
    close: { configurable: true, value() {} },
  });
  using _dialogMethods = {
    [Symbol.dispose]() {
      Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
      Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
    },
  };
  using transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = String(input);
    if (path.endsWith("/projects/project-a"))
      return Response.json({ id: "project-a", name: "招聘", teamId: null, workDirectory: null });
    if (path.endsWith("/tasks/manual-2"))
      return Response.json({ ...task, status: "awaiting-review" });
    if (path.endsWith("/activity")) return Response.json({ tasks: [], workflows: [] });
    if (path.endsWith("/workflow-version"))
      return Response.json({ workflowVersionId: "hiring/v2", projectId: "project-a", steps: [] });
    if (path.endsWith("/execution/result"))
      return Response.json({
        taskId: "manual-2",
        summary: "初审产出",
        text: "真实执行结果",
        savedAt: "2026-11-29T08:00:00Z",
      });
    if (path.endsWith("/result")) return Response.json({ taskStatus: "awaiting-review" });
    if (path.endsWith("/messages?kind=step-thread&stepId=draft"))
      return Response.json({ messages: [], nextCursor: null });
    if (path.endsWith("/events")) return new Response(new ReadableStream());
    if (path.endsWith("/reviews/decide")) {
      decisions.push(JSON.parse(String(init?.body)));
      throw new TypeError("Review connection lost");
    }
    if (path.endsWith("/reviews/draft/1/output"))
      return Response.json({
        stepId: "draft",
        attempt: 1,
        text: "本次待审草稿",
        files: [{ materialId: "review-file", name: "待审.txt" }],
      });
    if (path.endsWith("/tasks/manual-2/materials/review-file")) {
      expect(init?.credentials).toBe("include");
      return new Response("评审附件", { headers: { "content-type": "text/plain" } });
    }
    if (path.endsWith("/review"))
      return Response.json({
        currentUserId: "reviewer",
        task: {
          task: {
            taskId: "manual-2",
            steps: [
              { stepId: "draft", executor: "人工评审", dependsOn: [], reviewerId: "reviewer" },
            ],
          },
          stepRuns: { draft: { stepId: "draft", status: "waitingReview", attempt: 1 } },
          version: 1,
          reviews: [
            {
              taskId: "manual-2",
              stepId: "draft",
              attempt: 1,
              status: "open",
              assignedReviewerId: "reviewer",
            },
          ],
        },
      });
    throw new Error(`Unexpected request ${path}`);
  });
  await using screen = await renderDom(<ProductApp />);
  const approve = () => screen.container.querySelector<HTMLButtonElement>(".review-approve");
  await vi.waitFor(() => expect(approve()?.disabled).toBe(false));
  expect(document.activeElement?.getAttribute("aria-label")).toBe("评审 draft · 尝试 1");
  const pendingOutput = screen.container.querySelector('[aria-label="待审产出"]');
  expect(pendingOutput?.textContent).toContain("本次待审草稿");
  await act(() => pendingOutput!.querySelector<HTMLButtonElement>("li button")!.click());
  await vi.waitFor(() =>
    expect(screen.container.querySelector('dialog[aria-label="待审.txt"]')?.textContent).toContain(
      "评审附件",
    ),
  );
  await act(() =>
    screen.container.querySelector<HTMLButtonElement>('dialog button[aria-label="关闭"]')!.click(),
  );
  await vi.waitFor(() => expect(screen.container.textContent).toContain("真实执行结果"));
  await act(() => approve()!.click());
  await vi.waitFor(() => expect(screen.container.textContent).toContain("Review connection lost"));
  await act(() => approve()!.click());
  await vi.waitFor(() => expect(decisions).toHaveLength(2));
  expect(decisions[1]).toEqual(decisions[0]);
  expect(transport.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(2);
});

it.each(["pending", "missing"])(
  "retries %s delivery with scoped file reads",
  async (receiptState) => {
    window.history.replaceState({}, "", "/#/projects/project-a/tasks/manual-2");
    let saved = false;
    Object.defineProperties(HTMLDialogElement.prototype, {
      showModal: { configurable: true, value() {} },
      close: { configurable: true, value() {} },
    });
    using _dialogMethods = {
      [Symbol.dispose]() {
        Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
        Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
      },
    };
    using transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const path = String(input);
      if (path.endsWith("/projects/project-a"))
        return Response.json({ id: "project-a", name: "招聘", teamId: null, workDirectory: null });
      if (path.endsWith("/tasks/manual-2"))
        return Response.json({
          ...task,
          status: saved ? "done" : "pending-delivery",
          input: { title: "原始申请", resume: "resume-1" },
          materialIds: ["resume-1"],
        });
      if (path.endsWith("/activity")) return Response.json({ tasks: [], workflows: [] });
      if (path.endsWith("/workflow-version"))
        return Response.json({ workflowVersionId: "hiring/v2", projectId: "project-a", steps: [] });
      if (path.endsWith("/execution/result")) return Response.json(null);
      if (path.endsWith("/result/retry")) {
        saved = true;
        return Response.json({ committed: true });
      }
      if (path.endsWith("/result"))
        return Response.json({
          taskStatus: saved ? "completed" : "launched",
          materials: [{ materialId: "resume-1", name: "原始简历.txt" }],
          ...(receiptState === "missing" && !saved
            ? {}
            : {
                receipt: {
                  projectId: "project-a",
                  taskId: "manual-2",
                  deliveryId: "delivery-1",
                  state: saved ? "saved" : "pending-delivery",
                  summary: "正式初审报告",
                  failureReason: "暂时无法保存",
                  files: [
                    {
                      materialId: "report-1",
                      name: "初审.txt",
                      mimeType: "text/plain",
                      sizeBytes: 16,
                    },
                  ],
                },
              }),
        });
      if (path.endsWith("/materials/report-1"))
        return new Response("已保存的正式报告", { headers: { "content-type": "text/plain" } });
      if (path.includes("/messages?")) return Response.json({ messages: [], nextCursor: null });
      if (path.endsWith("/events")) return new Response(new ReadableStream());
      if (path.endsWith("/review"))
        return Response.json({ error: { code: "unknown_task" } }, { status: 404 });
      throw new Error(`Unexpected request ${path}`);
    });
    await using screen = await renderDom(<ProductApp />);
    const button = (label: string) =>
      [...screen.container.querySelectorAll<HTMLButtonElement>("button")].find(
        (entry) => entry.textContent?.trim() === label,
      );
    await vi.waitFor(() =>
      expect(button("重试保存结果"), screen.container.textContent ?? "").toBeDefined(),
    );
    const original = [...screen.container.querySelectorAll("details")].find(
      (entry) => entry.querySelector("summary")?.textContent === "本次派发材料",
    )!;
    expect(original.textContent).toContain("原始申请");
    expect(original.textContent).toContain("原始简历.txt");
    await act(() => button("重试保存结果")!.click());
    await vi.waitFor(() => expect(screen.container.textContent).toContain("正式初审报告"));
    await act(() =>
      screen.container.querySelector<HTMLButtonElement>('[aria-label="结果"] li button')!.click(),
    );
    await vi.waitFor(() =>
      expect(
        screen.container.querySelector('dialog[aria-label="初审.txt"]')?.textContent,
      ).toContain("已保存的正式报告"),
    );
    expect(
      transport.mock.calls.some(
        ([path, init]) =>
          String(path).endsWith("/tasks/manual-2/result/retry") && init?.method === "POST",
      ),
    ).toBe(true);
    expect(
      transport.mock.calls.some(([path]) =>
        String(path).endsWith("/tasks/manual-2/materials/report-1"),
      ),
    ).toBe(true);
  },
);
