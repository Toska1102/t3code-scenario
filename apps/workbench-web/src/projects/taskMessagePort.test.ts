import { describe, expect, it, vi } from "vite-plus/test";

import type { RootGoalSnapshot } from "./rootGoalClient";
import { taskMessagePort } from "./taskMessagePort";

const goal = {
  taskId: "task-1",
  status: "running",
  steps: [
    { id: "draft", attempt: 2, nodeId: "writer", status: "succeeded" },
    { id: "review", attempt: 1, nodeId: "checker", status: "failed" },
  ],
  execution: { workflowVersionId: "wf-1@3" },
} as unknown as RootGoalSnapshot;

function setup(overrides?: { goal?: RootGoalSnapshot }) {
  const message = vi.fn(async () => ({}));
  const submitRoleChat = vi.fn(async () => ({}));
  const adjust = vi.fn(async () => ({}));
  const upload = vi.fn(async (file: File) => ({ materialId: "m-1", name: file.name }));
  const port = taskMessagePort({
    projectId: "project-1",
    taskId: "task-1",
    readGoal: async () => overrides?.goal ?? goal,
    clients: { message, submitRoleChat, adjust, upload },
  });
  return { port, message, submitRoleChat, adjust };
}

const base = {
  requestId: "req-1",
  text: "按原要求再跑一次",
  recipient: { kind: "root" as const },
  materialIds: [],
};

describe("task message routing", () => {
  it("sends an ordinary message through the task conversation without materials", async () => {
    const { port, message, adjust } = setup();
    await port.send({ ...base, mode: "message", step: null });
    expect(message).toHaveBeenCalledWith({ text: "按原要求再跑一次", requestId: "req-1" });
    expect(adjust).not.toHaveBeenCalled();
  });

  it("passes only the files the sender added to the task materials", async () => {
    const { port, message } = setup();
    await port.send({ ...base, mode: "message", step: null, materialIds: ["m-1"] });
    expect(message).toHaveBeenCalledWith({
      text: "按原要求再跑一次",
      requestId: "req-1",
      materialIds: ["m-1"],
    });
  });

  it("sends role feedback along the existing feedback boundary", async () => {
    const { port, submitRoleChat, message } = setup();
    await port.send({
      ...base,
      mode: "feedback",
      recipient: { kind: "role", roleId: "writer" },
      step: null,
    });
    expect(submitRoleChat).toHaveBeenCalledWith({
      requestId: "req-1",
      roleId: "writer",
      text: "按原要求再跑一次",
      task: { taskId: "task-1" },
    });
    expect(message).not.toHaveBeenCalled();
  });

  it("targets exactly the chosen step and attempt, with the pinned node and plan version", async () => {
    const { port, adjust } = setup();
    await port.send({
      ...base,
      mode: "step",
      step: { stepId: "review", attempt: 1, action: "retry" },
    });
    expect(adjust).toHaveBeenCalledWith({
      requestId: "req-1",
      action: "retry",
      stepId: "review",
      attempt: 1,
      nodeId: "checker",
      planVersionId: "wf-1@3",
      text: "按原要求再跑一次",
    });
  });

  it("maps a change of this step onto the pinned replan action", async () => {
    const { port, adjust } = setup();
    await port.send({
      ...base,
      mode: "step",
      step: { stepId: "review", attempt: 1, action: "adjust" },
    });
    expect(adjust).toHaveBeenCalledWith(expect.objectContaining({ action: "replan" }));
  });

  it("refuses a step whose attempt already moved on instead of redirecting it", async () => {
    const { port, adjust } = setup();
    await expect(
      port.send({
        ...base,
        mode: "step",
        step: { stepId: "review", attempt: 1, action: "retry" },
        recipient: { kind: "root" },
      }),
    ).resolves.toBeUndefined();
    await expect(
      port.send({
        ...base,
        requestId: "req-2",
        mode: "step",
        step: { stepId: "draft", attempt: 1, action: "redo" },
      }),
    ).rejects.toThrow("任务步骤已变化");
    expect(adjust).toHaveBeenCalledTimes(1);
  });
});
