import type {
  TaskDetailSnapshot,
  TaskDetailStatus,
  TaskDetailStepStatus,
} from "@t3tools/contracts";
import type { useCopy } from "../i18n/LanguageProvider";
import type { ProjectTask } from "./productMounts";
import { hasSavedResult, isRootSuccess } from "./RootGoalContent";
import type { RootGoalSnapshot } from "./rootGoalClient";

function goalStatus(status: string): TaskDetailStatus {
  switch (status) {
    case "queued":
    case "planning":
      return "planning";
    case "draft":
      return "draft";
    case "awaiting_start":
      return "awaiting-start";
    case "replanning":
      return "paused";
    case "waiting_input":
      return "awaiting-input";
    case "waiting_review":
      return "awaiting-review";
    case "pending_delivery":
      return "pending-delivery";
    case "completed":
      return "done";
    case "failed":
    case "cancelled":
      return status;
    default:
      return "running";
  }
}

export function taskListStatus(task: ProjectTask): TaskDetailStatus {
  return task.hasOpenReview && task.status !== "failed"
    ? "awaiting-review"
    : goalStatus(task.status);
}

export const goalStepId = (step: Record<string, unknown>, index: number) =>
  String(step.stepId ?? step.id ?? index);

export const goalStepStatus = (status: unknown): TaskDetailStepStatus => {
  switch (status) {
    case "succeeded":
      return "done";
    case "waiting_input":
      return "waiting-input";
    case "waiting_review":
      return "waiting-review";
    case "running":
    case "failed":
    case "cancelled":
      return status;
    default:
      return "pending";
  }
};

export function legacyGoalDetail(
  snapshot: RootGoalSnapshot,
  t: ReturnType<typeof useCopy>,
): TaskDetailSnapshot {
  const { taskId, goal, steps } = snapshot;
  const nodes = steps.map((step, index) => ({
    id: goalStepId(step, index),
    title: String(
      step.title ?? step.name ?? t("子任务 {count}", "Subtask {count}", { count: index + 1 }),
    ),
    agentName: String(step.nodeId ?? step.executor ?? ""),
    status: goalStepStatus(step.status),
  }));
  return {
    taskId,
    title: goal,
    status: isRootSuccess(snapshot.status)
      ? snapshot.directAnswer || hasSavedResult(snapshot.result)
        ? "done"
        : "pending-delivery"
      : goalStatus(snapshot.status),
    workflowVersion: snapshot.execution?.workflowVersionId ?? "",
    planOrigin: "goal",
    completedSteps: nodes.filter((step) => step.status === "done").length,
    totalSteps: nodes.length,
    graph: {
      steps: nodes,
      edges: steps.flatMap((step, index) =>
        Array.isArray(step.dependsOn)
          ? step.dependsOn
              .filter((id): id is string => typeof id === "string")
              .map((from) => ({ from, to: goalStepId(step, index) }))
          : [],
      ),
    },
    activities: [],
    agentTrail: { available: false },
    conversations: [
      {
        scope: { taskId, kind: "project-assistant", stepId: null },
        label: t("根节点会话", "Root agent conversation"),
      },
    ],
  };
}
