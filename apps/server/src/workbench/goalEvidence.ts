import { WorkbenchGoalEvidenceReference, WorkbenchGoalLeafResult } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  createGoalEvidence,
  recoverGoalEvidence,
} from "../../../../packages/workbench-core/src/tasks/application/GoalEvidence.ts";
import type { WorkbenchFiles } from "./files/WorkbenchFiles.ts";
import { GoalError, goalKey } from "./WorkbenchGoalStore.ts";

export const invalidEvidence = (reason?: string, cause?: unknown) =>
  new GoalError({
    status: 422,
    code: "invalid_evidence",
    cause,
    message:
      reason ??
      "Required evidence is missing, expired, or does not match its source. Check the current attempt and evidence location before retrying.",
  });

const decodeLeafResult = Schema.decodeUnknownOption(WorkbenchGoalLeafResult);

export function recoverGoalEvidenceFromActivity(output: unknown, attempt: number) {
  const decoded = decodeLeafResult(output);
  if (
    decoded._tag === "None" ||
    decoded.value.needsInput ||
    !("handoff" in decoded.value) ||
    !decoded.value.handoff
  )
    return;
  return recoverGoalEvidence(decoded.value, decoded.value.handoff, attempt);
}

export function makeGoalEvidence(files: WorkbenchFiles["Service"]) {
  return createGoalEvidence({
    digest: goalKey,
    sameReference: Schema.toEquivalence(WorkbenchGoalEvidenceReference),
    validReference: Schema.is(WorkbenchGoalEvidenceReference),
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
        .pipe(Effect.mapError((cause) => invalidEvidence(undefined, cause)));
      return yield* Effect.try({
        try: () => ({
          digest: file.digest,
          text: new TextDecoder("utf-8", { fatal: true }).decode(file.bytes),
        }),
        catch: (cause) => invalidEvidence(undefined, cause),
      });
    }),
  });
}
