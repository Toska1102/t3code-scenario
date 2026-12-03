import { getByRole, getByText, queryByText } from "@testing-library/dom";
import { act } from "react";
import { expect, it, vi } from "vite-plus/test";

import { renderDom } from "../../test/renderDom";
import { ProductApp } from "./ProductApp";

const project = { id: "project-a", name: "研究项目", teamId: null, workDirectory: null };

const conversationScope = {
  taskId: "goal-1",
  projectId: "project-a",
  kind: "project-assistant" as const,
  stepId: null,
};

function detail(title: string) {
  return {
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
          title,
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
  };
}

const currentSnapshot = {
  taskId: "goal-1",
  goal: "核实预算",
  status: "replanning",
  message: "待补充信息",
  result: null,
  steps: [
    {
      id: "research",
      nodeId: "研究岗",
      attempt: 2,
      status: "waiting_input",
      input: "核实来源",
      dependsOn: [],
    },
  ],
  rounds: [
    {
      roundId: "round-1",
      planVersionId: "plan-1",
      ordinal: 1,
      endedAt: "2026-01-01T00:00:00.000Z",
      reason: "replanned",
    },
  ],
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
  detail: { ...detail("当前步骤"), status: "running" },
};

const historicalSnapshot = {
  ...currentSnapshot,
  status: "waiting_input",
  message: "历史状态",
  steps: [
    {
      id: "research",
      nodeId: "研究岗",
      attempt: 1,
      status: "waiting_input",
      input: "核实来源",
      dependsOn: [],
    },
  ],
  detail: detail("历史步骤"),
};

it("navigates from an ended round back to the paused replan state through ProductApp", async () => {
  window.history.replaceState({}, "", "/workbench#/projects/project-a/goals/goal-1?round=round-1");
  using _transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = String(input);
    expect(init?.method ?? "GET").toBe("GET");
    if (path.endsWith("/projects/project-a")) return Response.json(project);
    if (path.endsWith("/goals/goal-1/rounds/round-1")) return Response.json(historicalSnapshot);
    if (path.endsWith("/goals/goal-1")) return Response.json(currentSnapshot);
    if (path.endsWith("/activity"))
      return Response.json({
        tasks: [
          {
            kind: "goal",
            id: "goal-1",
            title: "核实预算",
            status: "replanning",
            statusLabel: "正在重规划",
            hasOpenReview: false,
            pendingReviews: [],
            workflow: null,
            plan: { stepCount: 1 },
          },
        ],
        workflows: [],
      });
    if (path.endsWith("/teams")) return Response.json({ teams: [] });
    return Response.json({ error: { message: "not found" } }, { status: 404 });
  });
  await using screen = await renderDom(<ProductApp />);
  await vi.waitFor(() => expect(getByText(screen.container, "历史步骤")).toBeTruthy());
  const selector = getByRole(screen.container, "combobox", {
    name: "运行版本",
  }) as HTMLSelectElement;
  expect(selector.value).toBe("round-1");
  const paused = getByRole(screen.container, "option", { name: /重规划中/ });
  await act(() => {
    selector.value = (paused as HTMLOptionElement).value;
    selector.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await vi.waitFor(() => expect(window.location.hash).not.toContain("round="));
  await vi.waitFor(() =>
    expect(getByText(screen.container, /正在重规划中，当前执行轮已暂停/)).toBeTruthy(),
  );
  const settled = getByRole(screen.container, "combobox", {
    name: "运行版本",
  }) as HTMLSelectElement;
  expect(settled.value).toBe("__replanning__");
  // The paused item names the current round once; no inert "current" duplicate remains.
  expect([...settled.querySelectorAll("option")].map((option) => option.value)).toEqual([
    "__replanning__",
    "round-1",
  ]);
  expect(getByText(screen.container, /重规划中 · v2 暂停/)).toBeTruthy();
  // The ended round's graph is not left standing in the paused central state.
  expect(queryByText(screen.container, "历史步骤")).toBeNull();
  window.history.replaceState({}, "", "/");
});
