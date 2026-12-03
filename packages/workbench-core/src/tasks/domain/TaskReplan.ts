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

export interface TaskReplanChanges {
  readonly added: readonly string[];
  readonly removed: readonly string[];
  readonly changed: readonly { readonly stepId: string; readonly fields: readonly string[] }[];
  readonly materialsAdded: readonly string[];
  readonly materialsRemoved: readonly string[];
}

/** The plan a paused replan would run, bound to the revision that produced it. */
export interface TaskReplanPreview {
  readonly revision: number;
  readonly status: "planning" | "ready" | "failed";
  readonly planVersionId?: string | undefined;
  readonly message?: string | undefined;
  readonly changes?: TaskReplanChanges | undefined;
}

/**
 * The exact version a person locked. Launch is persisted separately so a lost
 * receipt or a restart resumes the same intent instead of asking again.
 */
export interface TaskReplanConfirmation {
  readonly requestId: string;
  readonly planVersionId: string;
  readonly actorId: string;
  readonly confirmedAt: string;
  readonly launch: "stopping" | "starting" | "started" | "failed";
  /** The one new execution round this confirmation may create. */
  readonly roundKey?: string | undefined;
  /** The old round's run at lock time, so a retry can never stop the new one. */
  readonly oldRunId?: string | undefined;
  readonly failure?: string | undefined;
}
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
  readonly preview?: TaskReplanPreview | undefined;
  readonly confirmation?: TaskReplanConfirmation | undefined;
  /** Attachments the user explicitly put into the new version. */
  readonly materialIds?: readonly string[] | undefined;
  /** The old round's run at the first accepted `=`, before any planning run attaches. */
  readonly pausedRunId?: string | undefined;
  /** The original authorized task materials locked when the replan opened. */
  readonly pausedMaterialIds?: readonly string[] | undefined;
  /** Message-only attachments the root may read while planning this change. */
  readonly planningMaterialIds?: readonly string[] | undefined;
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

export type ConfirmTaskReplanRejectionCode = "not_ready" | "stale_version" | "already_confirmed";

export interface ConfirmTaskReplanInput {
  readonly requestId: string;
  readonly planVersionId: string;
  readonly actorId: string;
  readonly confirmedAt: string;
}

export type ConfirmTaskReplanResult =
  | { readonly confirmation: TaskReplanConfirmation }
  | {
      readonly code: ConfirmTaskReplanRejectionCode;
      readonly message: string;
      readonly currentPlanVersionId?: string;
    };

/**
 * Lock one exact preview version. A replay of the same request returns the stored
 * confirmation, so a lost receipt cannot create a second launch intent; any older
 * or newer version is refused with the version that is actually confirmable.
 */
export function confirmTaskReplan(
  replan: TaskReplan,
  input: ConfirmTaskReplanInput,
): ConfirmTaskReplanResult {
  const existing = replan.confirmation;
  if (existing) {
    if (existing.requestId === input.requestId && existing.planVersionId === input.planVersionId)
      return { confirmation: existing };
    return {
      code: "already_confirmed",
      message: "新版计划已经锁定，不能再确认或取消。",
      currentPlanVersionId: existing.planVersionId,
    };
  }
  const preview = replan.preview;
  if (preview?.status !== "ready" || preview.planVersionId === undefined)
    return {
      code: "not_ready",
      message: "新版计划还没有生成完整版本，不能确认。",
    };
  if (preview.revision !== replan.revisions || preview.planVersionId !== input.planVersionId)
    return {
      code: "stale_version",
      message: "这一版计划已过期，请打开最新完整计划后再确认。",
      currentPlanVersionId: preview.planVersionId,
    };
  return {
    confirmation: {
      requestId: input.requestId,
      planVersionId: preview.planVersionId,
      actorId: input.actorId,
      confirmedAt: input.confirmedAt,
      launch: "stopping",
    },
  };
}

interface PlanChangeStep {
  readonly id: string;
  readonly nodeId: string;
  readonly input?: string | undefined;
  readonly expectedOutput?: string | undefined;
  readonly taskType?: string | undefined;
  readonly dependsOn: readonly string[];
  readonly reviewRuleIds?: readonly string[] | undefined;
  readonly reviewRules?:
    | readonly { readonly ownerNodeId: string; readonly ruleId: string }[]
    | undefined;
}

/** What the locked version changes compared with the round it replaces. */
export function taskReplanChanges(
  previous: readonly PlanChangeStep[],
  next: readonly PlanChangeStep[],
  previousMaterials: readonly string[] = [],
  nextMaterials: readonly string[] = [],
): TaskReplanChanges {
  const before = new Map(previous.map((step) => [step.id, step]));
  const after = new Map(next.map((step) => [step.id, step]));
  const fields: Array<keyof PlanChangeStep> = [
    "nodeId",
    "input",
    "expectedOutput",
    "taskType",
    "dependsOn",
    "reviewRuleIds",
    "reviewRules",
  ];
  return {
    added: next.filter((step) => !before.has(step.id)).map((step) => step.id),
    removed: previous.filter((step) => !after.has(step.id)).map((step) => step.id),
    changed: next.flatMap((step) => {
      const old = before.get(step.id);
      if (!old) return [];
      const changed = fields.filter((field) => {
        const before = old[field];
        const after = step[field];
        if (Array.isArray(before) && Array.isArray(after))
          return JSON.stringify([...before].sort()) !== JSON.stringify([...after].sort());
        return JSON.stringify(before ?? null) !== JSON.stringify(after ?? null);
      });
      return changed.length ? [{ stepId: step.id, fields: changed }] : [];
    }),
    materialsAdded: nextMaterials.filter((id) => !previousMaterials.includes(id)),
    materialsRemoved: previousMaterials.filter((id) => !nextMaterials.includes(id)),
  };
}

/** Whether a workflow cancel receipt belongs to a round a locked replan retired. */
export function replanCancelSuperseded(
  state: {
    readonly retiredRoundKeys?: readonly string[] | undefined;
    readonly taskReplan?:
      | { readonly confirmation?: { readonly oldRunId?: string | undefined } | undefined }
      | undefined;
  },
  key: string,
  runId: string,
) {
  if (state.retiredRoundKeys?.includes(key)) return true;
  const confirmation = state.taskReplan?.confirmation;
  return confirmation?.oldRunId !== undefined && confirmation.oldRunId === runId;
}

/** Any write that belongs to the old round is refused while a replan is open. */
export const blockedByTaskReplan = (replan: TaskReplan | undefined) => replan !== undefined;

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
  if (current?.confirmation) return undefined;
  return current?.pausedFrom;
}
