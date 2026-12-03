import { describe, expect, it } from "vite-plus/test";

import {
  acceptTaskReplan,
  blockedByTaskReplan,
  cancelTaskReplan,
  reviewAcceptedBeforePause,
  taskReplanEligible,
  taskReplanStopped,
  taskReplanStopProven,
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

  it("blocks old-round writes while paused", () => {
    expect(blockedByTaskReplan(undefined)).toBe(false);
    expect(blockedByTaskReplan(openReplan)).toBe(true);
  });

  it("keeps a review accepted before the pause and refuses a later one", () => {
    expect(reviewAcceptedBeforePause(openReplan, "2024-01-01T00:00:05.000Z")).toBe(true);
    expect(reviewAcceptedBeforePause(openReplan, openReplan.acceptedAt)).toBe(true);
    expect(reviewAcceptedBeforePause(openReplan, "2024-01-01T00:00:11.000Z")).toBe(false);
    expect(reviewAcceptedBeforePause(undefined, "2024-01-01T00:00:11.000Z")).toBe(false);
  });
});
