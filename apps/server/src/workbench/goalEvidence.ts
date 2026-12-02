import * as Effect from "effect/Effect";
import { createGoalEvidence } from "../../../../packages/workbench-core/src/tasks/application/GoalEvidence.ts";
import type { WorkbenchFiles } from "./files/WorkbenchFiles.ts";
import { GoalError, goalKey } from "./WorkbenchGoalStore.ts";

export const invalidEvidence = (reason?: string) =>
  new GoalError({
    status: 422,
    code: "invalid_evidence",
    message:
      reason ??
      "Required evidence is missing, expired, or does not match its source. Check the current attempt and evidence location before retrying.",
  });

export function makeGoalEvidence(files: WorkbenchFiles["Service"]) {
  return createGoalEvidence({
    digest: goalKey,
    invalid: invalidEvidence,
    material: Effect.fn("WorkbenchGoals.readEvidenceMaterial")(function* (task, materialId) {
      if (!task.materialIds?.includes(materialId)) return yield* invalidEvidence();
      const file = yield* files
        .read({
          projectId: task.projectId,
          taskId: task.taskId,
          actor: { kind: "workbench-admin", userId: task.actor },
          materialId,
          requireActive: true,
        })
        .pipe(Effect.mapError(() => invalidEvidence()));
      return yield* Effect.try({
        try: () => ({
          digest: file.digest,
          text: new TextDecoder("utf-8", { fatal: true }).decode(file.bytes),
        }),
        catch: () => invalidEvidence(),
      });
    }),
  });
}
