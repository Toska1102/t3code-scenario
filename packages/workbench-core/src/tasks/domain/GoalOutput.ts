import {
  reviewerForSeat,
  type WorkbenchReviewStep,
  type WorkbenchTaskReviewState,
} from "../workbenchReview.ts";

export interface GoalOutput {
  readonly id: string;
  readonly attempt: number;
  readonly status: string;
  readonly output?: string | undefined;
}

export type GoalReviewGates = ReadonlyMap<string, readonly WorkbenchReviewStep[]>;

export function goalDependenciesCurrent(
  dependencies: readonly string[],
  outputs: readonly GoalOutput[],
  reviewed: WorkbenchTaskReviewState,
  gates: GoalReviewGates,
  localReviewerId?: string,
): boolean {
  return dependencies.every((id) =>
    goalOutputCurrent(
      outputs.find((output) => output.id === id),
      reviewed,
      gates.get(id) ?? [],
      localReviewerId,
    ),
  );
}

export function goalOutputCurrent(
  output: GoalOutput | undefined,
  reviewed: WorkbenchTaskReviewState | undefined,
  gates: readonly WorkbenchReviewStep[],
  localReviewerId?: string,
): boolean {
  if (!output || output.status !== "succeeded" || !output.output || !reviewed) return false;
  const run = reviewed.stepRuns[output.id];
  if (run?.attempt !== output.attempt || run.status !== "succeeded") return false;
  return gates.every((gate) => {
    const definition = reviewed.task.steps.find((step) => step.stepId === gate.stepId);
    const gateRun = reviewed.stepRuns[gate.stepId];
    if (
      !definition ||
      definition.reviewerId !== gate.reviewerId ||
      definition.dependsOn.length !== 1 ||
      definition.dependsOn[0] !== output.id ||
      gateRun?.status !== "approved"
    ) {
      return false;
    }
    const decision = reviewed.reviews.find(
      (record) => record.stepId === gate.stepId && record.attempt === gateRun.attempt,
    );
    return (
      decision?.taskId === reviewed.task.taskId &&
      decision.status === "approved" &&
      decision.assignedReviewerId === definition.reviewerId &&
      (definition.assignedReviewerOnly
        ? (decision.decidedByActorId === definition.reviewerId ||
            decision.decidedByActorId ===
              reviewerForSeat(decision.assignedReviewerId, localReviewerId)) &&
          decision.outputAttempts?.[output.id] === output.attempt
        : (decision.outputAttempts?.[output.id] ?? decision.attempt) === output.attempt)
    );
  });
}
