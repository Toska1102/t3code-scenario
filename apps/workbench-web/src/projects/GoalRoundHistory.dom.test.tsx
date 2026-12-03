import { getByRole, getByText, queryByRole, queryByText } from "@testing-library/dom";
import { act, useEffect, useState } from "react";
import { expect, it, vi } from "vite-plus/test";

import { renderDom } from "../../test/renderDom";
import { ProjectChatScope } from "./ProjectChat";
import { RootGoalTask } from "./RootGoalTask";
import type { Project } from "./productClient";

const project: Project = {
  id: "project-a",
  name: "研究项目",
  teamId: null,
  workDirectory: null,
};

const conversationScope = {
  taskId: "goal-1",
  projectId: "project-a",
  kind: "project-assistant" as const,
  stepId: null,
};

function snapshot(options: {
  title: string;
  status: string;
  message: string;
  attempt: number;
  result?: unknown;
  roundHistory?: "legacy" | "reconstructed";
  roundSignOffs?: readonly {
    stepId: string;
    attempt: number;
    status: "approved" | "returned" | "invalidated";
    reviewerId: string;
    decidedAt?: string;
    reason?: string;
  }[];
  rounds?: readonly {
    roundId: string;
    planVersionId: string;
    ordinal?: number;
    endedAt: string;
    reason?: "replanned";
  }[];
}) {
  return {
    taskId: "goal-1",
    goal: "核实预算",
    status: options.status,
    message: options.message,
    result: options.result ?? null,
    ...(options.roundHistory && { roundHistory: options.roundHistory }),
    ...(options.roundSignOffs && { roundSignOffs: options.roundSignOffs }),
    steps: [
      {
        id: "research",
        nodeId: "研究岗",
        attempt: options.attempt,
        status: options.status,
        input: "核实来源",
        dependsOn: [],
      },
    ],
    rounds: options.rounds ?? [
      {
        roundId: "round-1",
        planVersionId: "plan-1",
        endedAt: "2026-01-01T00:00:00.000Z",
        reason: "replanned",
      },
    ],
    detail: {
      taskId: "goal-1",
      title: "核实预算",
      status: "awaiting-input",
      workflowVersion: "goal-plan/fixture",
      planOrigin: "goal",
      completedSteps: 0,
      totalSteps: 1,
      graph: {
        steps: [
          {
            id: "research",
            title: options.title,
            agentName: "研究岗",
            kind: "execution",
            status: "waiting-input",
          },
        ],
        edges: [],
      },
      activities: [],
      agentTrail: { available: false },
      conversations: [{ scope: conversationScope, label: "根节点会话" }],
    },
  };
}

let selectRound: ((roundId?: string) => void) | undefined;

function Harness({ initialRoundId }: { initialRoundId?: string }) {
  const [roundId, setRoundId] = useState(initialRoundId);
  useEffect(() => {
    selectRound = setRoundId;
  }, []);
  return (
    <ProjectChatScope projectId="project-a">
      <RootGoalTask project={project} taskId="goal-1" {...(roundId ? { roundId } : {})} />
    </ProjectChatScope>
  );
}

it("keeps the live round when a late historical round response arrives", async () => {
  window.history.replaceState({}, "", "/workbench#/projects/project-a/goals/goal-1");
  const lateHistory = Promise.withResolvers<Response>();
  using _transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = String(input);
    expect(init?.method ?? "GET").toBe("GET");
    if (path.endsWith("/projects/project-a")) return Response.json(project);
    if (path.endsWith("/goals/goal-1/rounds/round-1")) return lateHistory.promise;
    if (path.endsWith("/goals/goal-1"))
      return Response.json(
        snapshot({
          title: "当前步骤",
          status: "waiting_input",
          message: "待补充信息",
          attempt: 2,
        }),
      );
    if (path.endsWith("/activity")) return Response.json({ tasks: [], workflows: [] });
    if (path.endsWith("/teams")) return Response.json({ teams: [] });
    return Response.json({ error: { message: "not found" } }, { status: 404 });
  });
  await using screen = await renderDom(<Harness initialRoundId="round-1" />);
  await vi.waitFor(() => expect(getByText(screen.container, "返回当前执行轮")).toBeTruthy());
  // The user returns to the live round before the historical read settles.
  await act(() => selectRound?.(undefined));
  await vi.waitFor(() => expect(getByText(screen.container, "当前步骤")).toBeTruthy());
  await act(async () => {
    lateHistory.resolve(
      Response.json(
        snapshot({
          title: "历史步骤",
          status: "waiting_input",
          message: "历史状态",
          attempt: 1,
        }),
      ),
    );
    await lateHistory.promise;
  });
  expect(queryByText(screen.container, "历史步骤")).toBeNull();
  expect(getByText(screen.container, "当前步骤")).toBeTruthy();
  // A stale response can never bring back the historical "back to current" action.
  expect(queryByText(screen.container, "返回当前执行轮")).toBeNull();
  window.history.replaceState({}, "", "/");
});

it("opens a historical round's saved result from its deep link", async () => {
  window.history.replaceState({}, "", "/workbench#/projects/project-a/goals/goal-1?round=round-1");
  using _transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = String(input);
    expect(init?.method ?? "GET").toBe("GET");
    if (path.endsWith("/projects/project-a")) return Response.json(project);
    if (path.endsWith("/goals/goal-1/rounds/round-1"))
      return Response.json(
        snapshot({
          title: "历史步骤",
          status: "completed",
          message: "已完成",
          attempt: 1,
          result: { id: "result-old", text: "历史正式结果" },
        }),
      );
    if (path.endsWith("/goals/goal-1"))
      return Response.json(
        snapshot({
          title: "当前步骤",
          status: "waiting_input",
          message: "待补充信息",
          attempt: 2,
        }),
      );
    if (path.endsWith("/activity")) return Response.json({ tasks: [], workflows: [] });
    if (path.endsWith("/teams")) return Response.json({ teams: [] });
    return Response.json({ error: { message: "not found" } }, { status: 404 });
  });
  await using screen = await renderDom(
    <ProjectChatScope projectId="project-a">
      <RootGoalTask project={project} taskId="goal-1" roundId="round-1" />
    </ProjectChatScope>,
  );
  const results = getByRole(screen.container, "region", { name: "任务结果" });
  await vi.waitFor(() => expect(getByRole(results, "button", { name: "下载结果" })).toBeTruthy());
  expect(getByRole(results, "link", { name: "预览结果" })).toBeTruthy();
  // The live round has no result, so the historical object is what the deep link serves.
  expect(getByText(screen.container, "返回当前执行轮")).toBeTruthy();
  window.history.replaceState({}, "", "/");
});

it("keeps a selected round's load pending/error scoped and retryable", async () => {
  window.history.replaceState({}, "", "/workbench#/projects/project-a/goals/goal-1?round=round-1");
  const firstRound = Promise.withResolvers<Response>();
  let roundCalls = 0;
  using _transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = String(input);
    expect(init?.method ?? "GET").toBe("GET");
    if (path.endsWith("/projects/project-a")) return Response.json(project);
    if (path.endsWith("/goals/goal-1/rounds/round-1")) {
      roundCalls += 1;
      if (roundCalls === 1) return firstRound.promise;
      return Response.json(
        snapshot({
          title: "历史步骤",
          status: "waiting_input",
          message: "历史状态",
          attempt: 1,
        }),
      );
    }
    if (path.endsWith("/goals/goal-1"))
      return Response.json(
        snapshot({
          title: "当前步骤",
          status: "waiting_input",
          message: "待补充信息",
          attempt: 2,
        }),
      );
    if (path.endsWith("/activity")) return Response.json({ tasks: [], workflows: [] });
    if (path.endsWith("/teams")) return Response.json({ teams: [] });
    return Response.json({ error: { message: "not found" } }, { status: 404 });
  });
  await using screen = await renderDom(
    <ProjectChatScope projectId="project-a">
      <RootGoalTask project={project} taskId="goal-1" roundId="round-1" />
    </ProjectChatScope>,
  );
  await vi.waitFor(() => expect(getByText(screen.container, "正在读取历史执行轮…")).toBeTruthy());
  // Only the option list falls back to the live snapshot while the history read settles.
  const pendingSelector = getByRole(screen.container, "combobox", {
    name: "运行版本",
  }) as HTMLSelectElement;
  expect([...pendingSelector.querySelectorAll("option")].map((option) => option.value)).toContain(
    "round-1",
  );
  // The live graph never stands in for the selected round while it loads.
  expect(queryByText(screen.container, "当前步骤")).toBeNull();
  await act(async () => {
    firstRound.resolve(Response.json({ error: { message: "读档失败" } }, { status: 503 }));
    await firstRound.promise;
  });
  await vi.waitFor(() => expect(getByText(screen.container, "无法读取历史执行轮。")).toBeTruthy());
  const selector = getByRole(screen.container, "combobox", { name: "运行版本" });
  expect(selector).toHaveProperty("value", "round-1");
  expect(getByRole(selector, "option", { name: /历史执行轮 · v1/ })).toBeTruthy();
  expect(queryByText(screen.container, "当前步骤")).toBeNull();
  await act(() => getByRole(screen.container, "button", { name: "重试读取历史轮" }).click());
  await vi.waitFor(() => expect(getByText(screen.container, "历史步骤")).toBeTruthy());
  expect(queryByText(screen.container, "当前步骤")).toBeNull();
  window.history.replaceState({}, "", "/");
});

it("flags a pre-snapshot round and shows only its original plan", async () => {
  window.history.replaceState(
    {},
    "",
    "/workbench#/projects/project-a/goals/goal-1?round=round-old",
  );
  const activityReads: string[] = [];
  using _transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = String(input);
    expect(init?.method ?? "GET").toBe("GET");
    if (path.endsWith("/projects/project-a")) return Response.json(project);
    if (path.endsWith("/goals/goal-1/rounds/round-old"))
      return Response.json(
        snapshot({
          title: "历史步骤",
          status: "completed",
          message: "",
          attempt: 1,
          result: { id: "result-old", text: "历史正式结果" },
          roundHistory: "legacy",
        }),
      );
    if (path.endsWith("/goals/goal-1"))
      return Response.json(
        snapshot({
          title: "当前步骤",
          status: "waiting_input",
          message: "待补充信息",
          attempt: 2,
        }),
      );
    if (path.includes("/steps/")) {
      if (path.includes("/activity")) activityReads.push(path);
      return Response.json({ messages: [], nextCursor: null });
    }
    if (path.endsWith("/activity")) return Response.json({ tasks: [], workflows: [] });
    if (path.endsWith("/teams")) return Response.json({ teams: [] });
    return Response.json({ error: { message: "not found" } }, { status: 404 });
  });
  await using screen = await renderDom(
    <ProjectChatScope projectId="project-a">
      <RootGoalTask project={project} taskId="goal-1" roundId="round-old" />
    </ProjectChatScope>,
  );
  await vi.waitFor(() => expect(getByText(screen.container, "历史步骤")).toBeTruthy());
  expect(getByText(screen.container, /此历史轮早于完整存档/)).toBeTruthy();
  expect(queryByText(screen.container, "当前步骤")).toBeNull();
  const results = getByRole(screen.container, "region", { name: "任务结果" });
  expect(getByRole(results, "button", { name: "下载结果" })).toBeTruthy();
  // A reconstructed round never borrows live run evidence; its step stays read-only.
  await act(() => getByRole(screen.container, "button", { name: "查看历史步骤" }).click());
  const step = getByRole(screen.container, "region", { name: /历史步骤 · 第 1 次尝试/ });
  await act(() => getByText(step, "步骤活动").click());
  await vi.waitFor(() => expect(getByText(step, /运行活动不可用/)).toBeTruthy());
  expect(activityReads).toEqual([]);
  window.history.replaceState({}, "", "/");
});

it("reads a historical step's activity with its exact attempt identity", async () => {
  window.history.replaceState({}, "", "/workbench#/projects/project-a/goals/goal-1?round=round-1");
  const activityReads: string[] = [];
  using _transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = String(input);
    expect(init?.method ?? "GET").toBe("GET");
    if (path.endsWith("/projects/project-a")) return Response.json(project);
    if (path.endsWith("/goals/goal-1/rounds/round-1"))
      return Response.json(
        snapshot({
          title: "历史步骤",
          status: "waiting_input",
          message: "历史状态",
          attempt: 1,
        }),
      );
    if (path.includes("/steps/research/activity")) {
      activityReads.push(path);
      return Response.json({
        stepId: "research",
        attempt: path.includes("historicalAttempt=1") ? 1 : 2,
        agentTrail: { available: false },
        currentAction: path.includes("historicalAttempt=1") ? "历史活动" : "当前活动",
        activities: [],
      });
    }
    if (path.includes("/steps/research/messages"))
      return Response.json({
        messages: [
          { id: "historical-message", role: "assistant", text: "历史工具记录", status: "sent" },
        ],
        nextCursor: null,
        attemptDetails: { input: "历史输入", output: "历史产出" },
      });
    if (path.endsWith("/goals/goal-1"))
      return Response.json(
        snapshot({
          title: "当前步骤",
          status: "waiting_input",
          message: "待补充信息",
          attempt: 2,
        }),
      );
    if (path.endsWith("/activity")) return Response.json({ tasks: [], workflows: [] });
    if (path.endsWith("/teams")) return Response.json({ teams: [] });
    return Response.json({ error: { message: "not found" } }, { status: 404 });
  });
  await using screen = await renderDom(
    <ProjectChatScope projectId="project-a">
      <RootGoalTask project={project} taskId="goal-1" roundId="round-1" />
    </ProjectChatScope>,
  );
  await vi.waitFor(() => expect(getByText(screen.container, "历史步骤")).toBeTruthy());
  await act(() => getByRole(screen.container, "button", { name: "查看历史步骤" }).click());
  const step = getByRole(screen.container, "region", { name: /历史步骤 · 第 1 次尝试/ });
  await act(() => getByText(step, "步骤活动").click());
  await vi.waitFor(() => expect(getByText(step, "历史活动")).toBeTruthy());
  expect(activityReads).toEqual([expect.stringMatching(/round=round-1&historicalAttempt=1$/)]);
  expect(queryByText(step, "当前活动")).toBeNull();
  expect(queryByText(step, "历史工具记录")).toBeTruthy();
  window.history.replaceState({}, "", "/");
});

it("binds each selected round's activity to its own attempt when switching rounds", async () => {
  window.history.replaceState({}, "", "/workbench#/projects/project-a/goals/goal-1");
  const rounds = [
    {
      roundId: "round-2",
      planVersionId: "plan-2",
      ordinal: 2,
      endedAt: "2026-01-02T00:00:00.000Z",
    },
    {
      roundId: "round-1",
      planVersionId: "plan-1",
      ordinal: 1,
      endedAt: "2026-01-01T00:00:00.000Z",
    },
  ];
  const activityReads: string[] = [];
  using _transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = String(input);
    expect(init?.method ?? "GET").toBe("GET");
    if (path.endsWith("/projects/project-a")) return Response.json(project);
    if (path.endsWith("/goals/goal-1/rounds/round-1"))
      return Response.json(
        snapshot({ title: "步骤A", status: "waiting_input", message: "A", attempt: 1, rounds }),
      );
    if (path.endsWith("/goals/goal-1/rounds/round-2"))
      return Response.json(
        snapshot({ title: "步骤B", status: "waiting_input", message: "B", attempt: 2, rounds }),
      );
    if (path.includes("/steps/research/activity")) {
      activityReads.push(path);
      const historical = /historicalAttempt=(\d+)/.exec(path)?.[1];
      return Response.json({
        stepId: "research",
        attempt: Number(historical ?? 3),
        agentTrail: { available: false },
        currentAction: historical === "1" ? "活动A" : historical === "2" ? "活动B" : "活动live",
        activities: [],
      });
    }
    if (path.includes("/steps/research/messages"))
      return Response.json({ messages: [], nextCursor: null });
    if (path.endsWith("/goals/goal-1"))
      return Response.json(
        snapshot({
          title: "当前步骤",
          status: "waiting_input",
          message: "live",
          attempt: 3,
          rounds,
        }),
      );
    if (path.endsWith("/activity")) return Response.json({ tasks: [], workflows: [] });
    if (path.endsWith("/teams")) return Response.json({ teams: [] });
    return Response.json({ error: { message: "not found" } }, { status: 404 });
  });
  await using screen = await renderDom(<Harness initialRoundId="round-1" />);
  await vi.waitFor(() => expect(getByText(screen.container, "步骤A")).toBeTruthy());
  await act(() => getByRole(screen.container, "button", { name: "查看步骤A" }).click());
  let step = getByRole(screen.container, "region", { name: /步骤A · 第 1 次尝试/ });
  await act(() => getByText(step, "步骤活动").click());
  await vi.waitFor(() => expect(getByText(step, "活动A")).toBeTruthy());
  // Switching A -> B must rebind the activity identity, not reuse A's read.
  await act(() => selectRound?.("round-2"));
  await vi.waitFor(() => expect(getByText(screen.container, "步骤B")).toBeTruthy());
  await act(() => getByRole(screen.container, "button", { name: "查看步骤B" }).click());
  step = getByRole(screen.container, "region", { name: /步骤B · 第 2 次尝试/ });
  await act(() => getByText(step, "步骤活动").click());
  await vi.waitFor(() => expect(getByText(step, "活动B")).toBeTruthy());
  expect(queryByRole(step, "button", { name: "查看历史活动" })).toBeNull();
  expect(activityReads).toEqual([
    expect.stringMatching(/round=round-1&historicalAttempt=1$/),
    expect.stringMatching(/round=round-2&historicalAttempt=2$/),
  ]);
  expect(queryByText(screen.container, "活动live")).toBeNull();
  window.history.replaceState({}, "", "/");
});

it("shows a selected round's archived sign-offs read-only without live reviews", async () => {
  window.history.replaceState({}, "", "/workbench#/projects/project-a/goals/goal-1?round=round-1");
  let reviewFetches = 0;
  using _transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = String(input);
    expect(init?.method ?? "GET").toBe("GET");
    if (path.endsWith("/projects/project-a")) return Response.json(project);
    if (path.endsWith("/goals/goal-1/rounds/round-1"))
      return Response.json(
        snapshot({
          title: "历史步骤",
          status: "completed",
          message: "已完成",
          attempt: 1,
          roundSignOffs: [
            {
              stepId: "review/research/approval",
              attempt: 1,
              status: "approved",
              reviewerId: "old-signer",
              decidedAt: "2026-01-01T00:00:00.000Z",
            },
          ],
        }),
      );
    if (path.endsWith("/review")) {
      reviewFetches += 1;
      return Response.json({ error: { message: "live review" } }, { status: 500 });
    }
    if (path.endsWith("/goals/goal-1"))
      return Response.json(
        snapshot({
          title: "当前步骤",
          status: "waiting_input",
          message: "待补充信息",
          attempt: 2,
        }),
      );
    if (path.endsWith("/activity")) return Response.json({ tasks: [], workflows: [] });
    if (path.endsWith("/teams")) return Response.json({ teams: [] });
    return Response.json({ error: { message: "not found" } }, { status: 404 });
  });
  await using screen = await renderDom(
    <ProjectChatScope projectId="project-a">
      <RootGoalTask project={project} taskId="goal-1" roundId="round-1" />
    </ProjectChatScope>,
  );
  await vi.waitFor(() => expect(getByText(screen.container, "历史签批（只读）")).toBeTruthy());
  const signOffs = getByRole(screen.container, "region", { name: "历史签批（只读）" });
  expect(getByText(signOffs, /old-signer/)).toBeTruthy();
  expect(getByText(signOffs, "已通过")).toBeTruthy();
  // Archived sign-offs are read-only and never trigger a live review read.
  expect(reviewFetches).toBe(0);
  expect(signOffs.querySelectorAll("button")).toHaveLength(0);
  // The history result link keeps the selected round.
  const resultsLink = getByRole(screen.container, "link", { name: "查看结果" });
  expect(resultsLink.getAttribute("href")).toContain("round=round-1");
  window.history.replaceState({}, "", "/");
});

it("resolves a historical result deep link and states when it is missing", async () => {
  window.history.replaceState({}, "", "/workbench#/projects/project-a/goals/goal-1");
  using _transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = String(input);
    expect(init?.method ?? "GET").toBe("GET");
    if (path.endsWith("/projects/project-a")) return Response.json(project);
    if (path.endsWith("/goals/goal-1/rounds/round-1"))
      return Response.json(
        snapshot({
          title: "历史步骤",
          status: "completed",
          message: "已完成",
          attempt: 1,
          result: { id: "result-historic", text: "历史正式结果" },
        }),
      );
    if (path.endsWith("/goals/goal-1"))
      return Response.json({
        ...snapshot({
          title: "当前步骤",
          status: "replanning",
          message: "待补充信息",
          attempt: 2,
        }),
        // The live round is mid-replan; the selected historical round must stay usable.
        taskReplan: {
          replanId: "replan-1",
          requestId: "change-1",
          text: "只做研究",
          revisions: 1,
          acceptedAt: "2026-01-01T00:00:00.000Z",
          pausedFrom: "waiting_input",
          pause: "paused",
          preview: { revision: 1, status: "planning" },
        },
      });
    if (path.endsWith("/activity")) return Response.json({ tasks: [], workflows: [] });
    if (path.endsWith("/teams")) return Response.json({ teams: [] });
    return Response.json({ error: { message: "not found" } }, { status: 404 });
  });
  {
    await using screen = await renderDom(
      <ProjectChatScope projectId="project-a">
        <RootGoalTask
          project={project}
          taskId="goal-1"
          roundId="round-1"
          destination={{ section: "results", resultId: "result-historic" }}
        />
      </ProjectChatScope>,
    );
    const results = getByRole(screen.container, "region", { name: "任务结果" });
    await vi.waitFor(() => expect(getByRole(results, "button", { name: "下载结果" })).toBeTruthy());
    // The paused live round does not suppress the selected history round's result link.
    const resultsLink = getByRole(screen.container, "link", { name: "查看结果" });
    expect(resultsLink.getAttribute("href")).toContain("round=round-1");
  }
  {
    await using screen = await renderDom(
      <ProjectChatScope projectId="project-a">
        <RootGoalTask
          project={project}
          taskId="goal-1"
          roundId="round-1"
          destination={{ section: "results", resultId: "missing-id" }}
        />
      </ProjectChatScope>,
    );
    const results = getByRole(screen.container, "region", { name: "任务结果" });
    await vi.waitFor(() => expect(getByText(results, /找不到请求的历史结果/)).toBeTruthy());
  }
  window.history.replaceState({}, "", "/");
});

it("keeps a source-step link inside the selected historical round", async () => {
  window.history.replaceState({}, "", "/workbench#/projects/project-a/goals/goal-1?round=round-1");
  const reference = {
    projectId: "project-a",
    taskId: "goal-1",
    stepId: "source",
    attempt: 1,
    digest: "0".repeat(64),
    start: 0,
    end: 5,
  };
  using _transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = String(input);
    expect(init?.method ?? "GET").toBe("GET");
    if (path.endsWith("/projects/project-a")) return Response.json(project);
    if (path.endsWith("/goals/goal-1/rounds/round-1"))
      return Response.json(
        snapshot({
          title: "历史步骤",
          status: "waiting_input",
          message: "历史状态",
          attempt: 1,
        }),
      );
    if (path.includes("/steps/research/messages"))
      return Response.json({
        messages: [],
        nextCursor: null,
        attemptDetails: {
          handoff: {
            question: "来源是什么？",
            conclusions: ["有来源"],
            measurements: [],
            unresolved: [],
            evidence: [{ stance: "supports", reference }],
          },
        },
      });
    if (path.endsWith("/goals/goal-1"))
      return Response.json(
        snapshot({
          title: "当前步骤",
          status: "waiting_input",
          message: "待补充信息",
          attempt: 2,
        }),
      );
    if (path.endsWith("/activity")) return Response.json({ tasks: [], workflows: [] });
    if (path.endsWith("/teams")) return Response.json({ teams: [] });
    return Response.json({ error: { message: "not found" } }, { status: 404 });
  });
  await using screen = await renderDom(
    <ProjectChatScope projectId="project-a">
      <RootGoalTask project={project} taskId="goal-1" roundId="round-1" />
    </ProjectChatScope>,
  );
  await vi.waitFor(() => expect(getByText(screen.container, "历史步骤")).toBeTruthy());
  await act(() => getByRole(screen.container, "button", { name: "查看历史步骤" }).click());
  const step = getByRole(screen.container, "region", { name: /历史步骤 · 第 1 次尝试/ });
  await act(() => getByRole(step, "button", { name: /支持证据/ }).click());
  const source = getByRole(step, "link", { name: "查看来源步骤" });
  const href = source.getAttribute("href") ?? "";
  expect(href).toContain("round=round-1");
  expect(href).toContain("section=step");
  expect(href).toContain("step=source");
  expect(href).toContain("attempt=1");
  window.history.replaceState({}, "", "/");
});

it.each([
  ["stopping", "重规划中 · v2 暂停"],
  ["starting", "正在启动新版…"],
  ["failed", "新版启动失败"],
] as const)("hides the live run view during confirmed handoff state %s", async (launch, label) => {
  const liveStopping = {
    ...snapshot({
      title: "当前步骤",
      status: "replanning",
      message: "旧轮仍在停止",
      attempt: 2,
      result: { id: "live-result", text: "实时结果" },
    }),
    replanProgress: launch,
    taskReplan: {
      replanId: "replan-1",
      requestId: "change-1",
      text: "只做研究",
      revisions: 1,
      acceptedAt: "2026-01-01T00:00:00.000Z",
      pausedFrom: "waiting_input",
      pause: "paused",
      preview: { revision: 1, status: "ready", planVersionId: "plan-2" },
      confirmation: {
        requestId: "confirm-1",
        planVersionId: "plan-2",
        actorId: "admin",
        confirmedAt: "2026-01-01T00:00:00.000Z",
        launch,
        roundKey: "round-2",
      },
    },
  };
  using _transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = String(input);
    expect(init?.method ?? "GET").toBe("GET");
    if (path.endsWith("/projects/project-a")) return Response.json(project);
    if (path.endsWith("/goals/goal-1/rounds/round-1"))
      return Response.json(
        snapshot({
          title: "历史步骤",
          status: "completed",
          message: "已完成",
          attempt: 1,
          result: { id: "historic-result", text: "历史结果" },
        }),
      );
    if (path.endsWith("/goals/goal-1")) return Response.json(liveStopping);
    if (path.endsWith("/activity")) return Response.json({ tasks: [], workflows: [] });
    if (path.endsWith("/teams")) return Response.json({ teams: [] });
    return Response.json({ error: { message: "not found" } }, { status: 404 });
  });
  {
    // The locked live round hides its graph and result and shows the stopping state.
    await using screen = await renderDom(
      <ProjectChatScope projectId="project-a">
        <RootGoalTask project={project} taskId="goal-1" />
      </ProjectChatScope>,
    );
    await vi.waitFor(() => {
      const selector = getByRole(screen.container, "combobox", { name: "运行版本" });
      expect(getByRole(selector, "option", { name: label })).toBeTruthy();
    });
    expect(queryByText(screen.container, "当前步骤")).toBeNull();
    expect(queryByRole(screen.container, "region", { name: "任务结果" })).toBeNull();
  }
  {
    // A separately selected ended round still serves its own data and download.
    await using screen = await renderDom(
      <ProjectChatScope projectId="project-a">
        <RootGoalTask project={project} taskId="goal-1" roundId="round-1" />
      </ProjectChatScope>,
    );
    await vi.waitFor(() => expect(getByText(screen.container, "历史步骤")).toBeTruthy());
    const results = getByRole(screen.container, "region", { name: "任务结果" });
    expect(getByRole(results, "button", { name: "下载结果" })).toBeTruthy();
    expect(queryByText(screen.container, "当前步骤")).toBeNull();
  }
  window.history.replaceState({}, "", "/");
});

it("gives a deep-linked older round a matching menu option", async () => {
  window.history.replaceState(
    {},
    "",
    "/workbench#/projects/project-a/goals/goal-1?round=round-old",
  );
  using _transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = String(input);
    expect(init?.method ?? "GET").toBe("GET");
    if (path.endsWith("/projects/project-a")) return Response.json(project);
    if (path.endsWith("/goals/goal-1/rounds/round-old"))
      return Response.json(
        snapshot({
          title: "历史步骤",
          status: "completed",
          message: "已完成",
          attempt: 1,
          // The live task no longer lists this round; the round read still does.
          rounds: [
            {
              roundId: "round-old",
              planVersionId: "plan-old",
              ordinal: 1,
              endedAt: "2026-01-01T00:00:00.000Z",
              reason: "replanned",
            },
          ],
        }),
      );
    if (path.endsWith("/goals/goal-1"))
      return Response.json({
        ...snapshot({
          title: "当前步骤",
          status: "waiting_input",
          message: "待补充信息",
          attempt: 2,
          rounds: [],
        }),
        taskReplan: undefined,
      });
    if (path.endsWith("/activity")) return Response.json({ tasks: [], workflows: [] });
    if (path.endsWith("/teams")) return Response.json({ teams: [] });
    return Response.json({ error: { message: "not found" } }, { status: 404 });
  });
  await using screen = await renderDom(
    <ProjectChatScope projectId="project-a">
      <RootGoalTask project={project} taskId="goal-1" roundId="round-old" />
    </ProjectChatScope>,
  );
  await vi.waitFor(() => expect(getByText(screen.container, "历史步骤")).toBeTruthy());
  const selector = getByRole(screen.container, "combobox", {
    name: "运行版本",
  }) as HTMLSelectElement;
  expect(selector.value).toBe("round-old");
  expect([...selector.querySelectorAll("option")].map((option) => option.value)).toContain(
    "round-old",
  );
  window.history.replaceState({}, "", "/");
});

it("does not leave a stored-evidence step permanently retrying", async () => {
  window.history.replaceState({}, "", "/workbench#/projects/project-a/goals/goal-1?round=round-1");
  using _transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = String(input);
    expect(init?.method ?? "GET").toBe("GET");
    if (path.endsWith("/projects/project-a")) return Response.json(project);
    if (path.endsWith("/goals/goal-1/rounds/round-1")) {
      const base = snapshot({
        title: "历史步骤",
        status: "completed",
        message: "已完成",
        attempt: 1,
      });
      return Response.json({
        ...base,
        detail: {
          ...base.detail,
          attemptEvidence: [
            {
              stepId: "research",
              attempt: 1,
              agentTrail: { available: false },
              currentAction: "冻结活动",
              activities: [
                {
                  id: "frozen-1",
                  kind: "step",
                  title: "冻结活动",
                  time: "2026-01-01T00:00:00.000Z",
                  actor: "T3",
                  stepId: "research",
                },
              ],
            },
          ],
        },
      });
    }
    if (path.endsWith("/goals/goal-1"))
      return Response.json(
        snapshot({ title: "当前步骤", status: "waiting_input", message: "待补充信息", attempt: 2 }),
      );
    if (path.endsWith("/activity")) return Response.json({ tasks: [], workflows: [] });
    if (path.endsWith("/teams")) return Response.json({ teams: [] });
    return Response.json({ error: { message: "not found" } }, { status: 404 });
  });
  await using screen = await renderDom(
    <ProjectChatScope projectId="project-a">
      <RootGoalTask project={project} taskId="goal-1" roundId="round-1" />
    </ProjectChatScope>,
  );
  await vi.waitFor(() => expect(getByText(screen.container, "历史步骤")).toBeTruthy());
  await act(() => getByRole(screen.container, "button", { name: "查看历史步骤" }).click());
  const step = getByRole(screen.container, "region", { name: /历史步骤 · 第 1 次尝试/ });
  await act(() => getByText(step, "步骤活动").click());
  await vi.waitFor(() => expect(step.textContent).toContain("冻结活动"));
  expect(step.textContent).not.toContain("正在重试 AgentTrail");
  window.history.replaceState({}, "", "/");
});

it("does not render another attempt's body for a mismatched deep link", async () => {
  window.history.replaceState(
    {},
    "",
    "/workbench#/projects/project-a/goals/goal-1?round=round-1&section=step&step=research&attempt=5",
  );
  using _transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = String(input);
    expect(init?.method ?? "GET").toBe("GET");
    if (path.endsWith("/projects/project-a")) return Response.json(project);
    if (path.endsWith("/goals/goal-1/rounds/round-1"))
      return Response.json(
        snapshot({
          title: "历史步骤",
          status: "completed",
          message: "已完成",
          attempt: 1,
          result: { id: "historic-result", text: "历史结果" },
        }),
      );
    // The frozen round only owns attempt 1 for this step; attempt 5 is refused.
    if (path.includes("/steps/research/messages"))
      return path.includes("historicalAttempt=5")
        ? Response.json({ error: { message: "not_found" } }, { status: 404 })
        : Response.json({ messages: [], nextCursor: null });
    if (path.endsWith("/goals/goal-1"))
      return Response.json(
        snapshot({ title: "当前步骤", status: "waiting_input", message: "待补充信息", attempt: 2 }),
      );
    if (path.endsWith("/activity")) return Response.json({ tasks: [], workflows: [] });
    if (path.endsWith("/teams")) return Response.json({ teams: [] });
    return Response.json({ error: { message: "not found" } }, { status: 404 });
  });
  await using screen = await renderDom(
    <ProjectChatScope projectId="project-a">
      <RootGoalTask
        project={project}
        taskId="goal-1"
        roundId="round-1"
        destination={{ section: "step", stepId: "research", attempt: 5 }}
      />
    </ProjectChatScope>,
  );
  await vi.waitFor(() => expect(getByText(screen.container, "历史步骤")).toBeTruthy());
  const step = getByRole(screen.container, "region", { name: /历史步骤 · 第 5 次尝试/ });
  // The archived attempt-1 body is not relabelled as attempt 5.
  expect(queryByText(step, "核实来源")).toBeNull();
  window.history.replaceState({}, "", "/");
});
