import {
  attemptCreated,
  canDecideReview,
  isCurrentOpenReview,
  buildReviewTask,
  isReviewReady,
  reviewerForSeat,
  findStep,
  returnImpact,
  type ReturnImpactInput,
  type WorkbenchReviewTask,
  type WorkbenchReviewRecord,
  type WorkbenchStepConsumption,
  type WorkbenchStepRun,
  type WorkbenchTaskReviewState,
} from "./workbenchReview.ts";
import type { WorkbenchReviewStore } from "./application/WorkbenchReviewStore.ts";

export type WorkbenchReviewErrorCode =
  | "unknown_task"
  | "unknown_step"
  | "review_not_open"
  | "review_read_only"
  | "review_paused"
  | "wrong_reviewer"
  | "idempotency_conflict"
  | "invalid_step_completion"
  | "blank_reason"
  | "invalid_return_target";

// @effect-diagnostics-next-line extendsNativeError:off -- The review port is shared with synchronous repository adapters.
export class WorkbenchReviewError extends Error {
  readonly code: WorkbenchReviewErrorCode;
  constructor(code: WorkbenchReviewErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export interface WorkbenchReviewQueueEntry {
  taskId: string;
  stepId: string;
  attempt: number;
  assignedReviewerId: string;
  effectiveReviewerId?: string;
  executor: string;
}

export interface WorkbenchReviewEvents {
  "review.opened": WorkbenchReviewRecord;
  "review.decided": WorkbenchReviewRecord;
  "attempt.created": { taskId: string; stepId: string; attempt: number };
}

export type WorkbenchReviewEvent = {
  [K in keyof WorkbenchReviewEvents]: { type: K; payload: WorkbenchReviewEvents[K] };
}[keyof WorkbenchReviewEvents];

export interface CreateWorkbenchReviewServiceOptions {
  store: WorkbenchReviewStore;
  localReviewerId?: string | undefined;
  now?: () => string;
  onEvent?: (event: WorkbenchReviewEvent) => void;
  /**
   * Runs inside the decision transaction, immediately before a new decision is
   * written. It must throw when the exact (task, step, attempt) is no longer
   * writable, so pause acceptance and the signature share one server order.
   */
  authorizeDecision?: (taskId: string) => void;
}

export interface DecideReviewInput {
  taskId: string;
  stepId: string;
  attempt: number;
  decision: "approve" | "return";
  reason?: string;
  returnToStepId?: string;
  requestId?: string;
}

export interface DecideReviewActor {
  /** Always derived from authentication by the transport layer, never from a payload. */
  actorId: string;
}

export interface RecordConsumptionInput {
  taskId: string;
  stepId: string;
  attempt: number;
  consumed: WorkbenchStepConsumption["consumed"];
}

function decisionReceipt(
  state: WorkbenchTaskReviewState,
  input: DecideReviewInput,
  actor: DecideReviewActor,
) {
  if (!input.requestId) return undefined;
  const receipt = state.reviews.find((review) => review.requestId === input.requestId);
  if (!receipt) return undefined;
  if (
    receipt.stepId !== input.stepId ||
    receipt.attempt !== input.attempt ||
    receipt.status !== (input.decision === "approve" ? "approved" : "returned") ||
    receipt.decidedByActorId !== actor.actorId ||
    (input.decision === "return" &&
      (receipt.reason !== input.reason || receipt.returnToStepId !== input.returnToStepId))
  ) {
    throw new WorkbenchReviewError(
      "idempotency_conflict",
      "Request ID already belongs to another decision",
    );
  }
  return receipt;
}

export function createWorkbenchReviewService(options: CreateWorkbenchReviewServiceOptions) {
  const { store, localReviewerId } = options;
  // @effect-diagnostics-next-line globalDate:off -- The clock can be supplied by the caller.
  const now = options.now ?? (() => new Date().toISOString());

  function mutateTask(
    taskId: string,
    mutate: (
      state: WorkbenchTaskReviewState,
      emit: (event: WorkbenchReviewEvent) => void,
    ) => WorkbenchTaskReviewState,
  ) {
    const events: WorkbenchReviewEvent[] = [];
    const next = store.mutateTask(taskId, (state) =>
      mutate(state, (event) => events.push(structuredClone(event))),
    );
    for (const event of events) options.onEvent?.(event);
    return next;
  }

  function requireTask(taskId: string): WorkbenchTaskReviewState {
    const state = store.getTask(taskId);
    if (!state) throw new WorkbenchReviewError("unknown_task", `Unknown task: ${taskId}`);
    return state;
  }

  function settleReadySteps(
    state: WorkbenchTaskReviewState,
    emit: (event: WorkbenchReviewEvent) => void,
  ): WorkbenchTaskReviewState {
    const succeeded = new Set(
      Object.values(state.stepRuns)
        .filter((run) => run.status === "succeeded" || run.status === "approved")
        .map((run) => run.stepId),
    );
    for (const step of state.task.steps) {
      const run = state.stepRuns[step.stepId];
      if (!run) throw new WorkbenchReviewError("unknown_step", `Unknown step: ${step.stepId}`);
      // The execution engine drives plain steps; only review steps open on join.
      if (!step.reviewerId || run.status !== "pending") continue;
      if (!isReviewReady(state.task, step.stepId, succeeded)) continue;
      const outputAttempts = Object.fromEntries(
        step.dependsOn.map((stepId) => [stepId, state.stepRuns[stepId]!.attempt]),
      );
      run.attempt = Math.max(run.attempt, ...Object.values(outputAttempts));
      const record: WorkbenchReviewRecord = {
        taskId: state.task.taskId,
        stepId: step.stepId,
        attempt: run.attempt,
        status: "open",
        assignedReviewerId: step.reviewerId,
        outputAttempts,
      };
      state.reviews.push(record);
      run.status = "waitingReview";
      emit({ type: "review.opened", payload: record });
    }
    return state;
  }

  return {
    createTask(input: {
      taskId: string;
      steps: WorkbenchReviewTask["steps"];
      /**
       * Set only by a graph whose executor records every dispatch, so an absent per-step record
       * there means the step never ran. Absent for manual graphs, which do not record.
       */
      consumptionRecording?: boolean;
    }): void {
      const stepRuns: Record<string, WorkbenchStepRun> = {};
      for (const step of input.steps) {
        stepRuns[step.stepId] = { stepId: step.stepId, attempt: 1, status: "pending" };
      }
      const events: WorkbenchReviewEvent[] = [];
      const created = store.createTask(
        settleReadySteps(
          {
            task: {
              ...buildReviewTask(input),
              ...(input.consumptionRecording === true
                ? { consumptionRecording: true as const }
                : {}),
            },
            stepRuns,
            reviews: [],
            version: 0,
          },
          (event) => events.push(structuredClone(event)),
        ),
      );
      if (!created)
        throw new WorkbenchReviewError("unknown_task", `Task already exists: ${input.taskId}`);
      for (const event of events) options.onEvent?.(event);
    },

    /**
     * Replace the reviewable graph with another execution round. Earlier rounds and
     * their signatures stay in history; every step gets a fresh attempt so an old
     * approval can never sign the same-named step of the new round.
     */
    startRound(input: {
      taskId: string;
      steps: WorkbenchReviewTask["steps"];
    }): WorkbenchTaskReviewState {
      const current = requireTask(input.taskId);
      return mutateTask(input.taskId, (state) => {
        const nextRuns: Record<string, WorkbenchStepRun> = {};
        for (const step of input.steps) {
          const previous = current.stepRuns[step.stepId];
          nextRuns[step.stepId] = {
            stepId: step.stepId,
            attempt: step.reviewerId ? 1 : (previous?.attempt ?? 0) + 1,
            status: "pending",
          };
        }
        state.task = buildReviewTask(input);
        state.stepRuns = nextRuns;
        return state;
      });
    },

    /** Execution engine reports a step output; opens the review once the join is satisfied. */
    completeStep(input: { taskId: string; stepId: string; attempt?: number }): void {
      requireTask(input.taskId);
      mutateTask(input.taskId, (state, emit) => {
        const run = state.stepRuns[input.stepId];
        if (!run) throw new WorkbenchReviewError("unknown_step", `Unknown step: ${input.stepId}`);
        if (
          findStep(state.task, input.stepId)?.reviewerId ||
          (input.attempt !== undefined && input.attempt !== run.attempt)
        ) {
          throw new WorkbenchReviewError(
            "invalid_step_completion",
            "Only the current execution attempt can complete a plain step",
          );
        }
        run.status = "succeeded";
        return settleReadySteps(state, emit);
      });
    },

    /** Pending reviews visible in the queue; `reviewerId` scopes it to one person's todo (D04). */
    listOpenReviews(query: { reviewerId?: string } = {}): WorkbenchReviewQueueEntry[] {
      const entries: WorkbenchReviewQueueEntry[] = [];
      for (const state of store.listTasks()) {
        const byStep = new Map(state.task.steps.map((step) => [step.stepId, step]));
        for (const record of state.reviews) {
          if (!isCurrentOpenReview(state, record)) continue;
          const effectiveReviewerId = reviewerForSeat(record.assignedReviewerId, localReviewerId);
          if (query.reviewerId && effectiveReviewerId !== query.reviewerId) continue;
          entries.push({
            taskId: record.taskId,
            stepId: record.stepId,
            attempt: record.attempt,
            assignedReviewerId: record.assignedReviewerId,
            ...(effectiveReviewerId === record.assignedReviewerId ? {} : { effectiveReviewerId }),
            executor: byStep.get(record.stepId)?.executor ?? "",
          });
        }
      }
      return entries;
    },

    getTaskSnapshot(taskId: string, currentUserId: string, canOperate: boolean) {
      const state = requireTask(taskId);
      const reviews = state.reviews.map((record) => {
        if (record.status !== "open") return record;
        const effectiveReviewerId = reviewerForSeat(record.assignedReviewerId, localReviewerId);
        return effectiveReviewerId === record.assignedReviewerId
          ? record
          : { ...record, effectiveReviewerId };
      });
      const actionableReviewCount = canOperate
        ? reviews.filter((record) => {
            const step = findStep(state.task, record.stepId);
            return (
              step &&
              isCurrentOpenReview(state, record) &&
              canDecideReview(
                state,
                step,
                currentUserId,
                record.effectiveReviewerId ?? record.assignedReviewerId,
              )
            );
          }).length
        : 0;
      return { task: { ...state, reviews }, currentUserId, canOperate, actionableReviewCount };
    },

    /**
     * Records the upstream outputs that a step attempt's dispatched context actually
     * contained. A return then invalidates exactly what read the old output (S48).
     */
    recordConsumption(input: RecordConsumptionInput): void {
      mutateTask(input.taskId, (state) => {
        const run = state.stepRuns[input.stepId];
        if (!run) throw new WorkbenchReviewError("unknown_step", `Unknown step: ${input.stepId}`);
        // Consumption belongs to the attempt that was actually dispatched; a stale
        // report must not attach to the current attempt, so it is dropped and no write lands.
        if (run.attempt !== input.attempt) return state;
        (state.consumedOutputs ??= {})[input.stepId] = {
          attempt: input.attempt,
          consumed: input.consumed.map((output) => ({
            stepId: output.stepId,
            attempt: output.attempt,
          })),
        };
        return state;
      });
    },

    redo(taskId: string, affectedStepIds: readonly string[]) {
      return mutateTask(taskId, (state, emit) => {
        applyRework(state, affectedStepIds, emit);
        return state;
      });
    },

    getTask(taskId: string): WorkbenchTaskReviewState | undefined {
      return store.getTask(taskId);
    },

    getReviewHistory(query: { taskId: string; stepId: string }): WorkbenchReviewRecord[] {
      return requireTask(query.taskId).reviews.filter((record) => record.stepId === query.stepId);
    },

    replayDecision(input: DecideReviewInput, actor: DecideReviewActor) {
      return decisionReceipt(requireTask(input.taskId), input, actor);
    },

    /**
     * Compare-and-set transactional review decision tied to task, step and attempt:
     * it commits only while the record for that exact key is still open, so stale or
     * duplicate submissions never produce a second result.
     */
    decideReview(input: DecideReviewInput, actor: DecideReviewActor): WorkbenchReviewRecord {
      requireTask(input.taskId);
      let decided: WorkbenchReviewRecord | undefined;
      mutateTask(input.taskId, (state, emit) => {
        const receipt = decisionReceipt(state, input, actor);
        if (receipt) {
          decided = receipt;
          return state;
        }
        options.authorizeDecision?.(input.taskId);
        const step = findStep(state.task, input.stepId);
        if (!step) throw new WorkbenchReviewError("unknown_step", `Unknown step: ${input.stepId}`);
        const record = state.reviews.find(
          (candidate) => candidate.stepId === input.stepId && candidate.attempt === input.attempt,
        );
        // The compare-and-set: only an open record at the exact (step, attempt) key commits.
        const run = state.stepRuns[input.stepId];
        if (!record || !run || !isCurrentOpenReview(state, record)) {
          throw new WorkbenchReviewError(
            "review_not_open",
            `Review ${input.stepId} attempt ${input.attempt} is not open`,
          );
        }
        const reviewerId = reviewerForSeat(record.assignedReviewerId, localReviewerId);
        if (!canDecideReview(state, step, actor.actorId, reviewerId)) {
          throw new WorkbenchReviewError(
            "wrong_reviewer",
            "Only the assigned reviewer can decide this review.",
          );
        }
        record.decidedByActorId = actor.actorId;
        record.decidedAt = now();
        if (input.requestId) record.requestId = input.requestId;
        decided = record;
        if (input.decision === "approve") {
          record.status = "approved";
          run.status = "approved";
        } else {
          if (typeof input.reason !== "string" || input.reason.trim().length === 0) {
            throw new WorkbenchReviewError("blank_reason", "A return needs a nonblank reason");
          }
          const target = findStep(state.task, input.returnToStepId ?? "");
          if (!target || !isAncestorOf(state.task, target.stepId, input.stepId)) {
            throw new WorkbenchReviewError(
              "invalid_return_target",
              `Invalid rework target: ${input.returnToStepId}`,
            );
          }
          record.status = "returned";
          record.reason = input.reason;
          record.returnToStepId = target.stepId;
          run.status = "returned";
          applyRework(state, returnImpact(impactOf(state), target.stepId), emit);
          emit({ type: "review.decided", payload: record });
          return state;
        }
        emit({ type: "review.decided", payload: record });
        return settleReadySteps(state, emit);
      });
      return decided!;
    },
  };
}

const impactOf = (state: WorkbenchTaskReviewState): ReturnImpactInput => ({
  steps: state.task.steps,
  attempts: Object.fromEntries(
    Object.values(state.stepRuns).map((run) => [run.stepId, run.attempt]),
  ),
  statuses: Object.fromEntries(
    Object.values(state.stepRuns).map((run) => [run.stepId, run.status]),
  ),
  consumptionRecording: state.task.consumptionRecording === true,
  ...(state.consumedOutputs ? { consumedOutputs: state.consumedOutputs } : {}),
});

function applyRework(
  state: WorkbenchTaskReviewState,
  affectedStepIds: Iterable<string>,
  emit: (event: WorkbenchReviewEvent) => void,
) {
  for (const stepId of affectedStepIds) {
    const previous = state.stepRuns[stepId];
    if (!previous) throw new WorkbenchReviewError("unknown_step", `Unknown step: ${stepId}`);
    for (const review of state.reviews) {
      if (review.stepId === stepId && review.status === "open") review.status = "invalidated";
    }
    const next = attemptCreated(previous);
    state.stepRuns[stepId] = { ...next, stepId, status: "pending" };
    emit({
      type: "attempt.created",
      payload: { taskId: state.task.taskId, stepId, attempt: next.attempt },
    });
  }
}

export type WorkbenchReviewService = ReturnType<typeof createWorkbenchReviewService>;

/** True when `ancestorId` is a transitive producer feeding `stepId` — a legal rework target. */
function isAncestorOf(task: WorkbenchReviewTask, ancestorId: string, stepId: string): boolean {
  const step = findStep(task, stepId);
  if (!step) return false;
  const visited = new Set<string>();
  const stack = [...step.dependsOn];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current === ancestorId) return true;
    if (visited.has(current)) continue;
    visited.add(current);
    const upstream = findStep(task, current);
    if (upstream) stack.push(...upstream.dependsOn);
  }
  return false;
}
