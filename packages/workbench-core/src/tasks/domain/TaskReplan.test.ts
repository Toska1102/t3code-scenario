import { describe, expect, it } from "vite-plus/test";

import {
  acceptTaskReplan,
  cancelTaskReplan,
  requestTaskReplanRestore,
  replanCancelSuperseded,
  taskReplanEligible,
  taskReplanChanges,
  taskReplanStopped,
  taskReplanStopProven,
  confirmTaskReplan,
  type TaskReplan,
} from "./TaskReplan.ts";

const openReplan: TaskReplan = {
  replanId: "replan-1",
  requestId: "req-1",
  text: "换一个执行顺序",
  revisions: 1,
  acceptedAt: "2024-01-01T00:00:10.000Z",
  pausedFrom: "running",
  pause: "paused",
};

describe("task-level replan", () => {
  it("accepts a first `=` only while the current round is active or recoverable", () => {
    for (const status of ["queued", "planning", "running", "waiting_review", "waiting_input"])
      expect(taskReplanEligible(status)).toBe(true);
    for (const status of ["draft", "awaiting_start", "completed", "failed", "cancelled"])
      expect(taskReplanEligible(status)).toBe(false);
  });

  it("refuses an ineligible task without opening a replan", () => {
    const result = acceptTaskReplan({
      current: undefined,
      status: "completed",
      requestId: "req-1",
      text: "改一下",
      replanId: "replan-1",
      acceptedAt: openReplan.acceptedAt,
    });
    expect(result).toEqual({
      code: "ineligible",
      message: "任务当前状态不能发起结构性重规划。",
    });
  });

  it("opens one replan that remembers the round status to restore", () => {
    const result = acceptTaskReplan({
      current: undefined,
      status: "waiting_review",
      requestId: "req-1",
      text: "换一个执行顺序",
      replanId: "replan-1",
      acceptedAt: openReplan.acceptedAt,
    });
    expect(result).toEqual({
      replan: { ...openReplan, pausedFrom: "waiting_review", pause: "pausing" },
      revised: false,
    });
    expect(cancelTaskReplan({ ...openReplan, pausedFrom: "waiting_review" })).toBe(
      "waiting_review",
    );
  });

  it("marks the old round paused only once its run stopped", () => {
    expect(taskReplanStopped({ ...openReplan, pause: "pausing" }).pause).toBe("paused");
    expect(taskReplanStopped(openReplan)).toEqual(openReplan);
  });

  it("proves stop only from an ended run with no live provider step", () => {
    const endStep = "onEnd";
    const cancelled = { status: "cancelled", endedAt: "2024-01-01T00:00:00.000Z" };
    expect(taskReplanStopProven({ run: cancelled, steps: [], endStep })).toBe(true);
    expect(
      taskReplanStopProven({
        run: cancelled,
        steps: [
          { name: "0/leaf/draft/1/0", status: "failed" },
          { name: endStep, status: "running" },
        ],
        endStep,
      }),
    ).toBe(true);
    // A running provider step is never proven, including before its thread is registered.
    expect(
      taskReplanStopProven({
        run: cancelled,
        steps: [{ name: "0/leaf/draft/1/0", status: "running" }],
        endStep,
      }),
    ).toBe(false);
    expect(
      taskReplanStopProven({
        run: cancelled,
        steps: [{ name: "advance/0", status: "running" }],
        endStep,
      }),
    ).toBe(false);
    // A missing row (failed read) or an active run is not proof.
    expect(taskReplanStopProven({ run: undefined, steps: [], endStep })).toBe(false);
    expect(
      taskReplanStopProven({ run: { status: "running", endedAt: null }, steps: [], endStep }),
    ).toBe(false);
  });

  it("revises the same replan on a continued `=` and invalidates the earlier preview", () => {
    const result = acceptTaskReplan({
      current: openReplan,
      status: "replanning",
      requestId: "req-2",
      text: "还是先做人审",
      replanId: "ignored",
      acceptedAt: "2024-01-01T00:00:20.000Z",
    });
    expect(result).toEqual({
      replan: {
        ...openReplan,
        requestId: "req-2",
        text: "还是先做人审",
        revisions: 2,
        acceptedAt: "2024-01-01T00:00:20.000Z",
      },
      revised: true,
    });
  });

  it("replays an exact requestId without forking or advancing the replan", () => {
    const result = acceptTaskReplan({
      current: openReplan,
      status: "replanning",
      requestId: "req-1",
      text: "换一个执行顺序",
      replanId: "other",
      acceptedAt: "2024-01-01T00:01:00.000Z",
    });
    expect(result).toEqual({ replan: openReplan, revised: false });
  });

  it("keeps one restore request per replan", () => {
    const requestedAt = "2024-01-01T00:00:30.000Z";
    const restored = requestTaskReplanRestore(openReplan, {
      requestId: "cancel-1",
      requestedAt,
    });
    expect(restored.restore).toEqual({ requestId: "cancel-1", requestedAt });
    // A second cancel request does not replace the one already accepted.
    expect(requestTaskReplanRestore(restored, { requestId: "cancel-2", requestedAt })).toEqual(
      restored,
    );
    expect(cancelTaskReplan(restored)).toBe("running");
  });
});

describe("task-level replan confirmation", () => {
  const ready: TaskReplan = {
    ...openReplan,
    preview: {
      revision: 1,
      status: "ready",
      planVersionId: "goal-plan/v2",
      changes: { added: [], removed: [], changed: [], materialsAdded: [], materialsRemoved: [] },
    },
  };
  const confirm = (replan: TaskReplan, planVersionId = "goal-plan/v2", requestId = "confirm-1") =>
    confirmTaskReplan(replan, {
      requestId,
      planVersionId,
      actorId: "admin",
      confirmedAt: "2024-01-01T00:00:30.000Z",
    });

  it("locks the exact latest preview and refuses an older or unready version", () => {
    const result = confirm(ready);
    expect(result).toMatchObject({
      confirmation: {
        requestId: "confirm-1",
        planVersionId: "goal-plan/v2",
        actorId: "admin",
        launch: "stopping",
      },
    });
    expect(confirm({ ...ready, preview: { ...ready.preview!, status: "planning" } })).toMatchObject(
      { code: "not_ready" },
    );
    expect(confirm(ready, "goal-plan/v1")).toMatchObject({
      code: "stale_version",
      currentPlanVersionId: "goal-plan/v2",
    });
    expect(confirm({ ...ready, preview: { ...ready.preview!, revision: 0 } })).toMatchObject({
      code: "stale_version",
    });
  });

  it("does not lock a ready version after accepting restore", () => {
    const restoring = requestTaskReplanRestore(ready, {
      requestId: "cancel-1",
      requestedAt: "2024-01-01T00:00:25.000Z",
    });
    expect(confirm(restoring)).toMatchObject({ code: "not_ready" });
  });

  it("replays the same confirmation without forking the launch intent", () => {
    const first = confirm(ready);
    if ("code" in first) throw new Error("expected a confirmation");
    const confirmed = { ...ready, confirmation: first.confirmation };
    expect(confirm(confirmed)).toEqual({ confirmation: first.confirmation });
    expect(confirm(confirmed, "goal-plan/v2", "confirm-2")).toMatchObject({
      code: "already_confirmed",
    });
  });

  it("scopes late-cancel ignores to the retired round, not later follow-ups", () => {
    const lock = {
      ...ready,
      confirmation: {
        requestId: "confirm-1",
        planVersionId: "goal-plan/v2",
        actorId: "admin",
        confirmedAt: "2024-01-01T00:00:30.000Z",
        launch: "stopping" as const,
        roundKey: "round/new",
        oldRunId: "run/old",
      },
    };
    expect(replanCancelSuperseded({ taskReplan: lock }, "round/old", "run/old")).toBe(true);
    expect(replanCancelSuperseded({ taskReplan: lock }, "round/new", "run/new")).toBe(false);
    expect(replanCancelSuperseded({ taskReplan: lock }, "message/followup", "run/followup")).toBe(
      false,
    );
    expect(
      replanCancelSuperseded({ retiredRoundKeys: ["round/old"] }, "round/old", "run/old"),
    ).toBe(true);
    expect(replanCancelSuperseded({}, "round/new", "run/new")).toBe(false);
  });

  it("cannot cancel once the new version is locked", () => {
    const first = confirm(ready);
    if ("code" in first) throw new Error("expected a confirmation");
    expect(cancelTaskReplan({ ...ready, confirmation: first.confirmation })).toBeUndefined();
    expect(cancelTaskReplan(ready)).toBe("running");
  });

  it("includes requirement, output, role and review-gate changes in the diff", () => {
    expect(
      taskReplanChanges(
        [
          {
            id: "research",
            nodeId: "research",
            input: "Research",
            expectedOutput: "Short note",
            taskType: "research",
            dependsOn: [],
          },
        ],
        [
          {
            id: "research",
            nodeId: "draft",
            input: "Research",
            expectedOutput: "Long report",
            taskType: "report",
            dependsOn: [],
            reviewRuleIds: ["accept"],
            reviewRules: [{ ownerNodeId: "draft", ruleId: "accept" }],
          },
        ],
      ),
    ).toMatchObject({
      changed: [
        {
          stepId: "research",
          fields: expect.arrayContaining([
            "nodeId",
            "expectedOutput",
            "taskType",
            "reviewRuleIds",
            "reviewRules",
          ]),
        },
      ],
    });
  });

  it("summarizes what the new version changes", () => {
    expect(
      taskReplanChanges(
        [
          { id: "research", nodeId: "research", dependsOn: [], input: "Research" },
          { id: "draft", nodeId: "draft", dependsOn: ["research"], input: "Draft" },
        ],
        [
          { id: "research", nodeId: "research", dependsOn: [], input: "Research again" },
          { id: "review", nodeId: "draft", dependsOn: ["research"], input: "Review" },
        ],
        ["file-a"],
        ["file-a", "file-b"],
      ),
    ).toEqual({
      added: ["review"],
      removed: ["draft"],
      changed: [{ stepId: "research", fields: ["input"] }],
      materialsAdded: ["file-b"],
      materialsRemoved: [],
    });
  });
});
