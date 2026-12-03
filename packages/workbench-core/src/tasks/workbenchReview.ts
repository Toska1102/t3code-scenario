import type {
  WorkbenchReviewRecord,
  WorkbenchReviewStep,
  WorkbenchReviewTask,
  WorkbenchTaskReviewState,
} from "../../../contracts/src/workbenchTaskDetail.ts";

export type {
  WorkbenchReviewRecord,
  WorkbenchReviewStep,
  WorkbenchReviewTask,
  WorkbenchStepRun,
  WorkbenchStepStatus,
  WorkbenchTaskReviewState,
} from "../../../contracts/src/workbenchTaskDetail.ts";

export const reviewerForSeat = (assignedReviewerId: string, localReviewerId?: string) =>
  localReviewerId ?? assignedReviewerId;

export function buildReviewTask(input: {
  taskId: string;
  steps: readonly WorkbenchReviewStep[];
}): WorkbenchReviewTask {
  return { taskId: input.taskId, steps: input.steps };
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
 * Steps that actually read the returned output (S48). A recorded attempt is followed by what
 * it recorded; a step with no record falls back to its structural edges, so upgrading or an
 * undispatched attempt never under-invalidates. Direct edges only, to a fixpoint: an
 * unaffected intermediate does not drag its dependents in.
 */
export function consumingStepIds(
  task: WorkbenchReviewTask,
  returnedStepId: string,
  consumedOutputs: Readonly<Record<string, WorkbenchStepConsumption>> | undefined,
): string[] {
  const recorded = consumedOutputs ?? {};
  const affected = new Set<string>([returnedStepId]);
  for (let changed = true; changed;) {
    changed = false;
    for (const step of task.steps) {
      if (affected.has(step.stepId)) continue;
      const record = recorded[step.stepId];
      const hit = record
        ? record.consumed.some((output) => affected.has(output.stepId))
        : step.dependsOn.some((upstream) => affected.has(upstream));
      if (!hit) continue;
      affected.add(step.stepId);
      changed = true;
    }
  }
  affected.delete(returnedStepId);
  return [...affected];
}

/** Steps that transitively consume the step's output, direct and indirect. */
export function downstreamStepIds(task: WorkbenchReviewTask, stepId: string): string[] {
  const dependents = new Map<string, string[]>();
  for (const step of task.steps) {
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
 * A returned output invalidates the approval of everything downstream of it (A04),
 * while steps on independent branches and historical review records stay intact (R10).
 */
export function invalidateApprovalsForReturn(
  task: WorkbenchReviewTask,
  returnedStepId: string,
  approvedStepIds: ReadonlySet<string>,
  consumedOutputs?: Readonly<Record<string, WorkbenchStepConsumption>>,
): Set<string> {
  const invalidated = new Set<string>([returnedStepId]);
  for (const stepId of consumingStepIds(task, returnedStepId, consumedOutputs)) {
    if (approvedStepIds.has(stepId)) invalidated.add(stepId);
  }
  return invalidated;
}

export interface WorkbenchStepAttempt {
  readonly attempt: number;
}

/** One upstream output placed into a step attempt's dispatched context. */
export interface WorkbenchOutputConsumption {
  readonly stepId: string;
  readonly attempt: number;
}

export interface WorkbenchStepConsumption {
  readonly attempt: number;
  readonly consumed: readonly WorkbenchOutputConsumption[];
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
