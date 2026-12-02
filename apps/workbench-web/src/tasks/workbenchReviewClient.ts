import {
  TaskDetailReviewOutput,
  WorkbenchTaskReviewSnapshot,
  type WorkbenchTaskReviewSummary,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { readResponse } from "../projects/productClient";
import { workbenchFetch } from "../http";
import type { ReviewDecision } from "./ReviewDecisionForm";
import type { ReviewQueueEntry } from "./ReviewQueue";
import type { TaskReviewSnapshot } from "./TaskReviewView";
import type { WorkbenchTaskReviewState } from "../../../../packages/workbench-core/src/tasks/workbenchReviewMemoryStore";

const decodeOutput = Schema.decodeUnknownSync(TaskDetailReviewOutput);
const decodeSnapshot = Schema.decodeUnknownOption(WorkbenchTaskReviewSnapshot);

/**
 * Thin HTTP client for the workbench review app port. Mount points:
 * - `GET  /api/workbench/reviews` → personal pending queue
 * - `POST /api/workbench/reviews/decide` → compare-and-set review decision
 * The server derives the actor from the session; the payload never carries it.
 */
export async function fetchReviewQueue(baseUrl: string): Promise<ReviewQueueEntry[]> {
  const response = await workbenchFetch(`${baseUrl}/workbench/reviews`, {
    credentials: "include",
    cache: "no-store",
  });
  const body = await response.json();
  if (!response.ok) throw new Error(body?.error?.message ?? "无法读取待办列表");
  return body.reviews;
}

export async function decideReview(
  baseUrl: string,
  input: ReviewDecision & { taskId: string; stepId: string; attempt: number },
): Promise<void> {
  const response = await workbenchFetch(`${baseUrl}/workbench/reviews/decide`, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  const body = await response.json();
  if (!response.ok) {
    throw { code: body?.error?.code ?? "unknown", message: body?.error?.message ?? "操作失败" };
  }
}

export async function fetchManualReviewOutput(
  projectId: string,
  taskId: string,
  stepId: string,
  attempt: number,
  signal: AbortSignal,
) {
  const projectPath = `/api/workbench/projects/${encodeURIComponent(projectId)}`;
  const response = await workbenchFetch(
    `${projectPath}/tasks/${encodeURIComponent(taskId)}/reviews/${encodeURIComponent(stepId)}/${attempt}/output`,
    { credentials: "include", cache: "no-store", signal },
  );
  const value: unknown = response.ok ? await response.json() : await readResponse(response);
  if (value === null) return null;
  const output = decodeOutput(value);
  if (output.stepId !== stepId || output.attempt !== attempt)
    throw new Error("评审产出不属于当前尝试。");
  return output;
}

export async function fetchTaskReviewSnapshot(
  baseUrl: string,
  taskId: string,
  signal?: AbortSignal,
): Promise<TaskReviewSnapshot & WorkbenchTaskReviewSummary> {
  const response = await workbenchFetch(
    `${baseUrl}/workbench/tasks/${encodeURIComponent(taskId)}/review`,
    {
      credentials: "include",
      cache: "no-store",
      ...(signal ? { signal } : {}),
    },
  );
  const body = await response.json();
  if (!response.ok)
    throw Object.assign(new Error(body?.error?.message ?? "无法读取任务评审"), {
      code: body?.error?.code,
    });
  const decoded = decodeSnapshot(body);
  const snapshot = decoded._tag === "Some" ? decoded.value : undefined;
  const task = snapshot?.task as WorkbenchTaskReviewState | undefined;
  if (!snapshot || task?.task?.taskId !== taskId)
    throw new Error("评审身份或任务数据不完整，请重新读取。");
  const { currentUserId, canOperate, actionableReviewCount } = snapshot;
  return {
    taskId,
    currentUserId,
    canOperate,
    actionableReviewCount,
    title: `${taskId} 运行进度`,
    steps: task.task.steps.map((step) => {
      const run = task.stepRuns[step.stepId];
      if (!run) throw new Error("评审步骤状态不完整，请重新读取。");
      return {
        ...step,
        ...(step.reviewerId && task.legacyGoal && { assignedReviewerOnly: true }),
        status: run.status,
        attempt: run.attempt,
      };
    }),
    reviews: task.reviews,
    queue: [],
  };
}
