import { describe, expect, it, vi } from "vite-plus/test";

import type { RootGoalSnapshot } from "./rootGoalClient";
import {
  attachmentModeError,
  isComposerError,
  taskMessagePort,
  type TaskMessageClients,
  type TaskMessageRequest,
} from "./taskMessagePort";

const goal = {
  taskId: "task-1",
  status: "running",
  steps: [
    { id: "draft", attempt: 2, nodeId: "writer", status: "succeeded" },
    { id: "review", attempt: 1, nodeId: "checker", status: "failed" },
  ],
  execution: { workflowVersionId: "wf-1@3" },
} as unknown as RootGoalSnapshot;

function setup(overrides?: {
  goal?: RootGoalSnapshot;
  changeTask?: TaskMessageClients["changeTask"];
  paused?: boolean;
  rootRoleId?: string;
}) {
  const message = vi.fn(async () => ({}));
  const submitRoleChat = vi.fn(async () => ({}));
  const adjust = vi.fn(async () => ({}));
  const upload = vi.fn(async (item: { name: string }) => ({
    materialId: "m-1",
    name: item.name,
  }));
  const port = taskMessagePort({
    taskId: "task-1",
    readGoal: async () => overrides?.goal ?? goal,
    ...(overrides?.rootRoleId !== undefined && { rootRoleId: overrides.rootRoleId }),
    ...(overrides?.paused !== undefined && { paused: overrides.paused }),
    clients: {
      message,
      submitRoleChat,
      adjust,
      ...(overrides?.changeTask && { changeTask: overrides.changeTask }),
      upload,
    },
  });
  return { port, message, submitRoleChat, adjust, upload };
}

const base: TaskMessageRequest = {
  requestId: "req-1",
  text: "看看这个",
  recipient: { kind: "root" },
  mode: "message",
  step: null,
  materialIds: [],
  retry: false,
};

describe("task message routing", () => {
  it("sends an ordinary message with the task's pending focus", async () => {
    const { port, message, submitRoleChat } = setup();
    await port.send({
      ...base,
      focus: { stepId: "review", attempt: 1 },
      materialIds: ["m-1"],
    });
    expect(message).toHaveBeenCalledWith({
      text: "看看这个",
      requestId: "req-1",
      materialIds: ["m-1"],
      messageScopedMaterials: true,
      focus: { stepId: "review", attempt: 1 },
    });
    expect(submitRoleChat).not.toHaveBeenCalled();
  });

  it("routes an addressed role question and feedback as separate kinds", async () => {
    const { port, submitRoleChat, message } = setup();
    await port.send({
      ...base,
      mode: "question",
      recipient: { kind: "role", roleId: "writer" },
    });
    expect(submitRoleChat).toHaveBeenLastCalledWith({
      requestId: "req-1",
      roleId: "writer",
      text: "看看这个",
      kind: "question",
      task: { taskId: "task-1" },
    });
    await port.send({
      ...base,
      mode: "feedback",
      recipient: { kind: "role", roleId: "writer" },
    });
    expect(submitRoleChat).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "feedback" }));
    expect(message).not.toHaveBeenCalled();
  });

  it("refuses attachments on a non-message mode instead of dropping them", async () => {
    const { port, submitRoleChat } = setup();
    await expect(
      port.send({
        ...base,
        mode: "feedback",
        recipient: { kind: "role", roleId: "writer" },
        materialIds: ["m-1"],
      }),
    ).rejects.toSatisfy((cause: unknown) => isComposerError(cause, "attachment_mode_unsupported"));
    expect(submitRoleChat).not.toHaveBeenCalled();
    expect((attachmentModeError() as { code?: string }).code).toBe("attachment_mode_unsupported");
  });

  it("targets exactly the chosen step and attempt, with the pinned node and plan version", async () => {
    const { port, adjust } = setup();
    await port.send({
      ...base,
      mode: "step",
      step: {
        stepId: "review",
        attempt: 1,
        action: "retry",
        nodeId: "checker",
        planVersionId: "wf-1@3",
      },
    });
    expect(adjust).toHaveBeenCalledWith({
      requestId: "req-1",
      action: "retry",
      stepId: "review",
      attempt: 1,
      nodeId: "checker",
      planVersionId: "wf-1@3",
      text: "看看这个",
    });
  });

  it("maps a change of this step onto the pinned replan action", async () => {
    const { port, adjust } = setup();
    await port.send({
      ...base,
      mode: "step",
      step: {
        stepId: "review",
        attempt: 1,
        action: "adjust",
        nodeId: "checker",
        planVersionId: "wf-1@3",
      },
    });
    expect(adjust).toHaveBeenCalledWith(expect.objectContaining({ action: "replan" }));
  });

  it("forwards a replacement item so previousMaterialId is preserved", async () => {
    const { port, upload } = setup();
    await port.upload({
      localId: "wblocal-1",
      name: "预算.txt",
      file: new File(["x"], "预算.txt", { type: "text/plain" }),
      status: "ready",
      previousMaterialId: "wbmat-old",
    });
    expect(upload).toHaveBeenCalledWith(
      expect.objectContaining({ previousMaterialId: "wbmat-old", localId: "wblocal-1" }),
    );
  });

  it("replays a pinned attempt for a retry but refuses a fresh moved attempt", async () => {
    const movedGoal = {
      ...goal,
      steps: [
        { id: "draft", attempt: 3, nodeId: "writer", status: "succeeded" },
        { id: "review", attempt: 2, nodeId: "checker", status: "failed" },
      ],
    } as unknown as RootGoalSnapshot;
    const fresh = setup({ goal: movedGoal });
    await expect(
      fresh.port.send({
        ...base,
        mode: "step",
        step: {
          stepId: "review",
          attempt: 1,
          action: "retry",
          nodeId: "checker",
          planVersionId: "wf-1@3",
        },
      }),
    ).rejects.toSatisfy((cause: unknown) => isComposerError(cause, "stale_step"));
    expect(fresh.adjust).not.toHaveBeenCalled();

    const replay = setup({ goal: movedGoal });
    await replay.port.send({
      ...base,
      mode: "step",
      step: {
        stepId: "review",
        attempt: 1,
        action: "retry",
        nodeId: "checker",
        planVersionId: "wf-1@3",
      },
      retry: true,
    });
    expect(replay.adjust).toHaveBeenCalledWith(expect.objectContaining({ attempt: 1 }));
  });

  it("reports a moved step as a stale rejection instead of redirecting it", async () => {
    const { port, adjust } = setup();
    await expect(
      port.send({
        ...base,
        mode: "step",
        step: {
          stepId: "draft",
          attempt: 1,
          action: "redo",
          nodeId: "writer",
          planVersionId: "wf-1@3",
        },
      }),
    ).rejects.toSatisfy((cause: unknown) => isComposerError(cause, "stale_step"));
    expect(adjust).not.toHaveBeenCalled();
  });

  it("keeps `=` unsupported until a real structural sender is supplied", async () => {
    const { port, message } = setup();
    expect(port.supportsTaskChange).toBe(false);
    await expect(port.send({ ...base, mode: "task" })).rejects.toSatisfy((cause: unknown) =>
      isComposerError(cause, "task_change_unsupported"),
    );
    expect(message).not.toHaveBeenCalled();

    const changeTask = vi.fn(async () => ({}));
    const withSender = setup({ changeTask });
    expect(withSender.port.supportsTaskChange).toBe(true);
    await withSender.port.send({ ...base, mode: "task", materialIds: ["m-2"] });
    expect(changeTask).toHaveBeenCalledWith({
      requestId: "req-1",
      text: "看看这个",
      materialIds: ["m-2"],
    });
  });

  it("answers an ordinary question through the root role-chat while a replan pauses the round", async () => {
    const { port, message, submitRoleChat } = setup({ paused: true, rootRoleId: "root" });
    await port.send({ ...base, text: "进度如何" });
    expect(submitRoleChat).toHaveBeenCalledWith({
      requestId: "req-1",
      roleId: "root",
      text: "进度如何",
      kind: "question",
      task: { taskId: "task-1" },
    });
    // No workflow message: the paused round takes no writes.
    expect(message).not.toHaveBeenCalled();
  });

  it("refuses a focused or attached pause-time message instead of queueing it", async () => {
    const { port, message, submitRoleChat } = setup({ paused: true, rootRoleId: "root" });
    await expect(port.send({ ...base, focus: { stepId: "review", attempt: 1 } })).rejects.toSatisfy(
      (cause: unknown) => isComposerError(cause, "replan_message_unsupported"),
    );
    await expect(port.send({ ...base, materialIds: ["m-1"] })).rejects.toSatisfy((cause: unknown) =>
      isComposerError(cause, "replan_message_unsupported"),
    );
    expect(message).not.toHaveBeenCalled();
    expect(submitRoleChat).not.toHaveBeenCalled();
  });
});
