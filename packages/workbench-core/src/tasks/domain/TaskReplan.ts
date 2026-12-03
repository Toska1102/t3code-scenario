/**
 * Task-level replan (`=`). One replan exists per task while paused; a second
 * accepted `=` revises it and invalidates the earlier preview. Only an explicit
 * cancel restores the old round.
 */

/** The round statuses a replan may pause and later restore. */
export type TaskReplanRoundStatus =
  | "queued"
  | "planning"
  | "running"
  | "replanning"
  | "waiting_input"
  | "waiting_review";

export interface TaskReplan {
  /** Stable across continued `=` revisions; the same replan throughout. */
  readonly replanId: string;
  /** The latest accepted `=` request; an exact replay is idempotent. */
  readonly requestId: string;
  readonly text: string;
  /** Increments on every accepted revision, which invalidates an older preview. */
  readonly revisions: number;
  /** Server acceptance time; review writes are ordered against it. */
  readonly acceptedAt: string;
  /** The execution-round status to restore when the replan is cancelled. */
  readonly pausedFrom: TaskReplanRoundStatus;
  /** `pausing` until the old round's run proves it ended, then `paused`. */
  readonly pause: "pausing" | "paused";
  /** Set once a cancel is accepted while the stop is still outstanding. */
  readonly restore?: { readonly requestId: string; readonly requestedAt: string } | undefined;
}

export type TaskReplanRejectionCode = "ineligible" | "idempotency_conflict";

export interface TaskReplanRejection {
  readonly code: TaskReplanRejectionCode;
  readonly message: string;
}

/** A task can start a replan while its current round is active or recoverable. */
const replanEligibleStatuses: ReadonlySet<string> = new Set([
  "queued",
  "planning",
  "running",
  "waiting_review",
  "waiting_input",
  "replanning",
]);

export const taskReplanEligible = (status: string): status is TaskReplanRoundStatus =>
  replanEligibleStatuses.has(status);

export interface AcceptTaskReplanInput {
  readonly current: TaskReplan | undefined;
  readonly status: string;
  readonly requestId: string;
  readonly text: string;
  readonly replanId: string;
  readonly acceptedAt: string;
}

export type AcceptTaskReplanResult =
  | {
      readonly replan: TaskReplan;
      /** True when an earlier accepted `=` was replaced by this one. */
      readonly revised: boolean;
    }
  | TaskReplanRejection;

/**
 * Accept one task-level `=` request. A task already paused accepts the next
 * `=` as a revision of the same replan; an exact requestId replay returns the
 * stored replan unchanged so a retried receipt cannot fork the replan.
 */
export function acceptTaskReplan(input: AcceptTaskReplanInput): AcceptTaskReplanResult {
  const { current } = input;
  if (current?.requestId === input.requestId) return { replan: current, revised: false };
  if (current !== undefined)
    return {
      replan: {
        ...current,
        requestId: input.requestId,
        text: input.text,
        revisions: current.revisions + 1,
        acceptedAt: input.acceptedAt,
      },
      revised: true,
    };
  if (!taskReplanEligible(input.status))
    return {
      code: "ineligible",
      message: "任务当前状态不能发起结构性重规划。",
    };
  return {
    replan: {
      replanId: input.replanId,
      requestId: input.requestId,
      text: input.text,
      revisions: 1,
      acceptedAt: input.acceptedAt,
      pausedFrom: input.status,
      pause: "pausing",
    },
    revised: false,
  };
}

/** Mark the old round fully stopped once its run has reached a terminal outcome. */
export function taskReplanStopped(replan: TaskReplan): TaskReplan {
  return replan.pause === "paused" ? replan : { ...replan, pause: "paused" };
}

export interface TaskReplanStopEvidence {
  /** The run read, or undefined when the run row could not be read. */
  readonly run: { readonly status: string; readonly endedAt: string | null } | undefined;
  /** The run's steps; the engine's own cleanup step is not a provider turn. */
  readonly steps: readonly { readonly name: string; readonly status: string }[];
  readonly endStep: string;
}

/**
 * Stop is proven only by a run that ended with no provider step still running.
 * A failed or missing read is never proof: the paused projection stays `pausing`
 * and restore is refused until the evidence is complete.
 */
export function taskReplanStopProven({ run, steps, endStep }: TaskReplanStopEvidence) {
  if (run === undefined) return false;
  if (run.status !== "cancelled" && run.endedAt === null) return false;
  return !steps.some((step) => step.status === "running" && step.name !== endStep);
}

/** Record the accepted restore request; one restore per replan, replays keep the first receipt. */
export function requestTaskReplanRestore(
  replan: TaskReplan,
  restore: { readonly requestId: string; readonly requestedAt: string },
): TaskReplan {
  return replan.restore === undefined ? { ...replan, restore } : replan;
}

/** Cancel is only meaningful while a replan is open; it restores the round. */
export function cancelTaskReplan(
  current: TaskReplan | undefined,
): TaskReplanRoundStatus | undefined {
  return current?.pausedFrom;
}
