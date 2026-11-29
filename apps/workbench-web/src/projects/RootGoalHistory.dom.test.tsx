import { act } from "react";
import { getByRole, getByText, queryByText } from "@testing-library/dom";
import { expect, it, vi } from "vite-plus/test";

import { renderDom } from "../../test/renderDom";
import { ProductApp } from "./ProductApp";

it("keeps the production task's step inspection read-only and independently recovers activity", async () => {
  window.history.replaceState({}, "", "/workbench#/projects/project-a/tasks/goal-1");
  let activityAttempts = 0;
  let historyReads = 0;
  using transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    expect(init?.method ?? "GET").toBe("GET");
    const path = String(input);
    if (path.endsWith("/projects/project-a")) return Response.json({ id: "project-a", name: "研究项目", teamId: null, workDirectory: null });
    if (path.endsWith("/goals/goal-1")) return Response.json({
      taskId: "goal-1", goal: "原始目标", status: "completed", message: "已完成", result: "正式结果",
      steps: [
        { id: "research", nodeId: "研究岗", attempt: 2, status: "succeeded", input: "核实来源", output: "研究产出" },
        { id: "write", nodeId: "写作岗", attempt: 1, status: "succeeded", output: "写作产出" },
      ],
    });
    if (path.includes("/steps/research/messages")) {
      historyReads += 1;
      expect(init?.credentials).toBe("same-origin");
      return Response.json({ messages: [{ id: "message-1", role: "assistant", text: "历史核实过程", status: "sent", textTruncated: true }], nextCursor: null });
    }
    if (path.endsWith("/steps/research/activity")) {
      activityAttempts += 1;
      return activityAttempts === 1
        ? Response.json({ error: { message: "AgentTrail 连接中断" } }, { status: 503 })
        : Response.json({ stepId: "research", attempt: 2, agentTrail: { available: false, reason: "AgentTrail 未连接" }, activities: [{ id: "activity-1", kind: "step", title: "研究运行记录", time: "时间未记录", actor: "T3", stepId: "research" }] });
    }
    if (path.endsWith("/steps/write/messages")) return Response.json({ messages: [{ id: "write-message", role: "assistant", text: "写作历史", status: "sent" }], nextCursor: null });
    if (path.endsWith("/steps/write/activity")) return Response.json({ stepId: "write", attempt: 1, agentTrail: { available: false, reason: "AgentTrail 未连接" }, activities: [] });
    return Response.json({ error: { message: "not found" } }, { status: 404 });
  });
  await using screen = await renderDom(<ProductApp />);
  await vi.waitFor(() => expect(getByRole(screen.container, "heading", { name: "任务详情 · 研究项目" })).toBeTruthy());
  await act(() => getByRole(screen.container, "button", { name: "查看子任务 1" }).click());
  const detail = getByRole(screen.container, "region", { name: "子任务 1 · 第 2 次尝试" });
  await vi.waitFor(() => expect(getByText(detail, "历史核实过程")).toBeTruthy());
  expect(getByText(detail, "记录已截断")).toBeTruthy();
  expect(getByText(detail, "AgentTrail 连接中断")).toBeTruthy();
  expect(getByText(detail, "研究产出")).toBeTruthy();
  expect(detail.querySelector("textarea, input, [contenteditable=true]")).toBeNull();
  const initialHistoryReads = historyReads;
  await act(() => getByRole(detail, "button", { name: "重试 AgentTrail" }).click());
  await vi.waitFor(() => expect(getByRole(detail, "button", { name: "研究运行记录" })).toBeTruthy());
  expect(historyReads).toBe(initialHistoryReads);
  expect(activityAttempts).toBe(2);
  expect(getByText(detail, "历史核实过程")).toBeTruthy();
  await act(() => getByRole(detail, "button", { name: "研究运行记录" }).click());
  expect(getByRole(screen.container, "button", { name: "查看子任务 1" }).getAttribute("aria-pressed")).toBe("true");
  await act(() => getByRole(screen.container, "button", { name: "查看子任务 2" }).click());
  const writing = getByRole(screen.container, "region", { name: "子任务 2 · 第 1 次尝试" });
  await vi.waitFor(() => expect(getByText(writing, "写作历史")).toBeTruthy());
  expect(queryByText(writing, "历史核实过程")).toBeNull();
  await act(() => getByRole(screen.container, "button", { name: "返回任务总览" }).click());
  expect(screen.container.querySelector('[aria-label="子任务 2 · 第 1 次尝试"]')).toBeNull();
  expect(getByText(getByRole(screen.container, "region", { name: "任务结果" }), "正式结果")).toBeTruthy();
  window.history.replaceState({}, "", "/");
});
