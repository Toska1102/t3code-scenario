import { useCallback } from "react";
import { productClient } from "./productClient";
import type { ProductMounts, ProjectTask } from "./productMounts";
import { useResource } from "./useResource";

export function projectTaskRoute(projectId: string, task: Pick<ProjectTask, "id" | "kind">) {
  return {
    page: task.kind === "goal" ? ("goal-task" as const) : ("task" as const),
    projectId,
    taskId: task.id,
  };
}

export function useProjectTasks(
  projectId: string,
  loadActivity: NonNullable<ProductMounts["loadProjectActivity"]> = productClient.projectActivity,
  enabled = true,
) {
  const load = useCallback(
    async (signal: AbortSignal) => {
      if (!enabled) return { tasks: [], workflows: [] };
      const activity = await loadActivity(projectId, signal);
      if (!Array.isArray(activity.tasks) || !Array.isArray(activity.workflows)) {
        throw new Error("项目任务与工作流数据不完整，请重试。");
      }
      return activity;
    },
    [projectId, loadActivity, enabled],
  );
  return useResource(load);
}
