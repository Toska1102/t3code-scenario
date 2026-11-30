import type { TaskDetailAttemptEvidence, TaskDetailStepStatus } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

import type { TaskAttemptThreadActivity } from "./TaskDetailThreads.ts";
import { agentTrailAvailability } from "./agentTrailAvailability.ts";

export function attemptEvidence(input: {
  readonly stepId: string;
  readonly attempt: number;
  readonly status: TaskDetailStepStatus | "superseded" | "paused";
  readonly waitReason?: "approval" | "input" | "dependency";
  readonly journal: TaskDetailAttemptEvidence["activities"];
  readonly environmentId?: string | null;
  readonly thread?: TaskAttemptThreadActivity;
}): TaskDetailAttemptEvidence {
  const { stepId, attempt, status, thread } = input;
  const running = status === "running";
  const waitReason = input.waitReason ?? (running ? (thread?.waitReason ?? "unknown") : undefined);
  const activities = [
    ...input.journal,
    ...(thread?.native ?? []),
    ...(thread?.external.activities ?? []),
  ].map((activity) => ({
    ...activity,
    stepId,
    attempt,
    ...(activity.active && (!running || activity.kind === "agenttrail") && { active: false }),
  }));
  let lastActivityAt = "";
  let latest = -Infinity;
  for (const time of [thread?.lastActivityAt, ...activities.map((activity) => activity.time)]) {
    if (!time) continue;
    const millis = Option.match(DateTime.make(time), {
      onNone: () => -Infinity,
      onSome: DateTime.toEpochMillis,
    });
    if (millis > latest) {
      latest = millis;
      lastActivityAt = time;
    }
  }
  const currentAction = waitReason
    ? {
        approval: "等待审批",
        input: "等待输入",
        dependency: "等待依赖步骤",
        tool: thread?.currentAction ?? "等待工具返回",
        unknown: "当前活动尚未记录",
      }[waitReason]
    : {
        pending: "等待调度",
        running: "运行中",
        done: "已完成",
        failed: "失败",
        blocked: "步骤受阻",
        cancelled: "已取消",
        superseded: "尝试已结束",
        paused: "已暂停",
        "waiting-input": "等待输入",
        "waiting-review": "等待审批",
      }[status];
  return {
    stepId,
    attempt,
    activities,
    agentTrail:
      thread?.external.status === "linked"
        ? { available: true }
        : agentTrailAvailability(
            input.environmentId != null ? "remote" : (thread?.external.status ?? "unlinked"),
          ),
    ...(waitReason !== undefined && { waitReason }),
    currentAction,
    lastActivityAt,
  };
}
