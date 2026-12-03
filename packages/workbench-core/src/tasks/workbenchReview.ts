import type {
  WorkbenchReviewRecord,
  WorkbenchReviewStep,
  WorkbenchReviewTask,
  WorkbenchStepConsumption,
  WorkbenchStepStatus,
  WorkbenchTaskReviewState,
} from "../../../contracts/src/workbenchTaskDetail.ts";

export type {
  WorkbenchReviewRecord,
  WorkbenchReviewStep,
  WorkbenchReviewTask,
  WorkbenchStepConsumption,
  WorkbenchStepRun,
  WorkbenchStepStatus,
  WorkbenchTaskReviewState,
} from "../../../contracts/src/workbenchTaskDetail.ts";

export const reviewerForSeat = (assignedReviewerId: string, localReviewerId?: string) =>
  localReviewerId ?? assignedReviewerId;

export function buildReviewTask(input: {
  taskId: string;
  steps: readonly WorkbenchReviewStep[];
  consumptionRecording?: boolean;
}): WorkbenchReviewTask {
  return {
    taskId: input.taskId,
    steps: input.steps,
    ...(input.consumptionRecording && { consumptionRecording: true }),
  };
}

export function findStep(
  task: WorkbenchReviewTask,
  stepId: string,
): WorkbenchReviewStep | undefined {
  return task.steps.find((step) => step.stepId === stepId);
}

/**
 * A review step opens only once every direct upstream step has succeeded (R06).
 * Parallel branches may complete in any order; the join waits for all of them.
 */
export function isReviewReady(
  task: WorkbenchReviewTask,
  stepId: string,
  succeededStepIds: ReadonlySet<string>,
): boolean {
  const step = findStep(task, stepId);
  if (!step) return false;
  return step.dependsOn.every((upstream) => succeededStepIds.has(upstream));
}

/**
 * How a step's return impact was decided. A live record names the exact output attempts that
 * step read, so a return follows it. A record for a superseded attempt, or no record at all,
 * leaves the structural edges as the only evidence. "recorded" with an empty list is a real
 * fact — the attempt read nothing — and must not be confused with absent legacy data.
 */
export type ConsumptionBasis = "recorded" | "stale" | "absent";

export interface ReturnImpactInput {
  readonly steps: readonly WorkbenchReviewStep[];
  /** Current attempt per step. A step missing here has no attempt to match against. */
  readonly attempts: Readonly<Record<string, number>>;
  /** Current attempt status per step, so a step that never ran is not given fake rework. */
  readonly statuses?: Readonly<Record<string, WorkbenchStepStatus>> | undefined;
  /**
   * The graph's own fact that every dispatch recorded its consumption from creation. Only then
   * does an absent record mean "never dispatched"; a legacy or mixed graph keeps the structural
   * fallback for the attempts that predate recording.
   */
  readonly consumptionRecording?: boolean | undefined;
  readonly consumedOutputs?: Readonly<Record<string, WorkbenchStepConsumption>> | undefined;
}

export function consumptionBasis(input: ReturnImpactInput, stepId: string): ConsumptionBasis {
  const record = input.consumedOutputs?.[stepId];
  if (!record) return "absent";
  const attempt = input.attempts[stepId];
  return attempt !== undefined && record.attempt === attempt ? "recorded" : "stale";
}

/**
 * Steps whose outputs must be redone because they actually read the returned output (S48/S49).
 * An attempt-exact record decides; a stale record or none falls back to the structural edges,
 * so upgrading or an undispatched attempt never under-invalidates. Direct edges only, to a
 * fixpoint: an intermediate that is not affected does not drag its dependents in.
 */
export function consumingStepIds(input: ReturnImpactInput, returnedStepId: string): string[] {
  const affected = new Set<string>([returnedStepId]);
  // Per-step records decide where they exist. Absence only means "never dispatched" on a graph
  // whose record is complete from creation: a legacy or mixed graph still has running attempts
  // with no record, and those must keep the structural fallback.
  const recordingComplete = input.consumptionRecording === true;
  const neverDispatched = (stepId: string) =>
    recordingComplete &&
    input.statuses?.[stepId] === "pending" &&
    (input.attempts[stepId] ?? 1) <= 1;
  // A producer counts only at the attempt being returned; an older output is already history.
  const read = (stepId: string) => {
    const record = input.consumedOutputs?.[stepId];
    if (!record || consumptionBasis(input, stepId) !== "recorded") return undefined;
    return record.consumed.filter(
      (output) => affected.has(output.stepId) && output.attempt === input.attempts[output.stepId],
    );
  };
  for (let changed = true; changed;) {
    changed = false;
    for (const step of input.steps) {
      if (affected.has(step.stepId)) continue;
      const record = read(step.stepId);
      const hit =
        record !== undefined
          ? record.length > 0
          : !neverDispatched(step.stepId) &&
            step.dependsOn.some((upstream) => affected.has(upstream));
      if (!hit) continue;
      affected.add(step.stepId);
      changed = true;
    }
  }
  affected.delete(returnedStepId);
  return [...affected];
}

/** Steps that transitively consume the step's output, direct and indirect. */
export function downstreamStepIds(steps: readonly WorkbenchReviewStep[], stepId: string): string[] {
  const dependents = new Map<string, string[]>();
  for (const step of steps) {
    for (const upstream of step.dependsOn) {
      const bucket = dependents.get(upstream) ?? [];
      bucket.push(step.stepId);
      dependents.set(upstream, bucket);
    }
  }
  const result: string[] = [];
  const visited = new Set<string>([stepId]);
  const queue = [...(dependents.get(stepId) ?? [])];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (visited.has(current)) continue;
    visited.add(current);
    result.push(current);
    queue.push(...(dependents.get(current) ?? []));
  }
  return result;
}

/**
 * Every step whose output must be redone after `returnedStepId` is returned, including the
 * returned step. Expiring the approvals those steps carried is `applyRework`'s job, since a
 * step that never completed has no approval to expire.
 */
export function returnImpact(
  input: ReturnImpactInput,
  returnedStepId: string,
): ReadonlySet<string> {
  const affected = new Set<string>([returnedStepId]);
  for (const stepId of consumingStepIds(input, returnedStepId)) affected.add(stepId);
  return affected;
}

export interface WorkbenchStepAttempt {
  readonly attempt: number;
}

/** Returning work starts an independent attempt; history from earlier attempts is kept. */
export function attemptCreated(previous: WorkbenchStepAttempt): WorkbenchStepAttempt {
  return { attempt: previous.attempt + 1 };
}

export function isCurrentOpenReview(
  state: WorkbenchTaskReviewState,
  record: WorkbenchReviewRecord,
): boolean {
  const run = state.stepRuns[record.stepId];
  return (
    record.status === "open" &&
    run?.status === "waitingReview" &&
    run.attempt === record.attempt &&
    Object.entries(record.outputAttempts ?? {}).every(
      ([stepId, attempt]) => state.stepRuns[stepId]?.attempt === attempt,
    )
  );
}

export function currentOpenReviewSteps(state: WorkbenchTaskReviewState | undefined): Set<string> {
  return new Set(
    state?.reviews
      .filter((record) => isCurrentOpenReview(state, record))
      .map((record) => record.stepId),
  );
}

export function canDecideReview(
  state: WorkbenchTaskReviewState,
  step: WorkbenchReviewStep,
  actorId: string,
  effectiveReviewerId: string,
): boolean {
  return !(step.assignedReviewerOnly || state.legacyGoal) || actorId === effectiveReviewerId;
}
