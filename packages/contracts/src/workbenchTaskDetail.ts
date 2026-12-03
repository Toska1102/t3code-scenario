import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { NonNegativeInt, PositiveInt } from "./baseSchemas.ts";

const taskDetailScopeFields = {
  taskId: Schema.String,
  projectId: Schema.optional(Schema.String),
  stepId: Schema.NullOr(Schema.String),
};

export const TaskDetailScope = Schema.Struct({
  ...taskDetailScopeFields,
  kind: Schema.Literals(["project-assistant", "step-thread", "observer"]),
});
export type TaskDetailScope = typeof TaskDetailScope.Type;

export const TaskDetailHistoryRequest = Schema.Union([
  Schema.Struct({
    ...taskDetailScopeFields,
    kind: Schema.Literal("step-thread"),
    attempt: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  }),
  Schema.Struct({
    ...taskDetailScopeFields,
    kind: Schema.Literals(["project-assistant", "observer"]),
    attempt: Schema.optionalKey(Schema.Never),
  }),
]);
export type TaskDetailHistoryRequest = typeof TaskDetailHistoryRequest.Type;

export const TaskDetailMessage = Schema.Struct({
  id: Schema.String,
  role: Schema.Literals(["user", "assistant"]),
  text: Schema.String,
  status: Schema.Literals(["sent", "pending", "failed"]),
  textTruncated: Schema.optional(Schema.Boolean),
});
export type TaskDetailMessage = typeof TaskDetailMessage.Type;

export const TaskDetailHistoryCursor = Schema.Struct({
  stepIndex: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  afterPosition: Schema.Int.check(Schema.isGreaterThanOrEqualTo(-1)),
  binding: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1000)),
});
export type TaskDetailHistoryCursor = typeof TaskDetailHistoryCursor.Type;
export interface TaskDetailHistoryPage {
  readonly messages: ReadonlyArray<TaskDetailMessage>;
  readonly nextCursor: TaskDetailHistoryCursor | null;
  readonly historyError?: string;
  readonly stepDetails?: {
    readonly output?: Schema.Json;
    readonly failureSummary?: string;
  };
}

export const TaskDetailSend = Schema.Struct({
  scope: TaskDetailScope,
  text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100_000)),
  requestId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
});

export const TaskDetailExecutionSnapshot = Schema.Struct({
  workflowVersionId: Schema.String,
  projectId: Schema.String,
  teamId: Schema.String,
  steps: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      agentInstanceId: Schema.String,
      model: Schema.String,
      brief: Schema.String,
      dependsOn: Schema.optional(Schema.Array(Schema.String)),
    }),
  ),
  review: Schema.optional(Schema.Struct({ stepId: Schema.String, title: Schema.String })),
  hardLimits: Schema.optional(
    Schema.Array(
      Schema.Struct({ kind: Schema.String, value: Schema.String, stepId: Schema.String }),
    ),
  ),
});

export const TaskDetailTaskRecord = Schema.Struct({
  taskId: Schema.String,
  projectId: Schema.String,
  teamId: Schema.String,
  dispatchKey: Schema.String,
  workflowVersionId: Schema.String,
  executorName: Schema.String,
  executorVersion: Schema.Number,
  input: Schema.Record(Schema.String, Schema.String),
  snapshot: TaskDetailExecutionSnapshot,
  status: Schema.Literals(["registered", "launched", "completed", "failed"]),
  runId: Schema.optional(Schema.String),
  failureReason: Schema.optional(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type TaskDetailTaskRecord = typeof TaskDetailTaskRecord.Type;

export const TaskDetailResult = Schema.Struct({
  resultId: Schema.String,
  taskId: Schema.String,
  summary: Schema.String,
  text: Schema.String,
  savedAt: Schema.String,
});
export type TaskDetailResult = typeof TaskDetailResult.Type;

export const TaskDetailReviewOutput = Schema.Struct({
  stepId: Schema.String,
  attempt: Schema.Number,
  text: Schema.String,
  files: Schema.Array(Schema.Struct({ materialId: Schema.String, name: Schema.String })),
});
export type TaskDetailReviewOutput = typeof TaskDetailReviewOutput.Type;

export type TaskDetailStepStatus =
  | "pending"
  | "running"
  | "done"
  | "failed"
  | "blocked"
  | "waiting-input"
  | "waiting-review"
  | "cancelled";
export const TaskDetailStatus = Schema.Literals([
  "draft",
  "awaiting-start",
  "scheduled",
  "planning",
  "awaiting-input",
  "cancelled",
  "running",
  "paused",
  "awaiting-review",
  "pending-delivery",
  "done",
  "failed",
]);
export type TaskDetailStatus = typeof TaskDetailStatus.Type;
export interface TaskDetailAttemptEvidence {
  readonly stepId: string;
  readonly attempt: number;
  readonly agentTrail: TaskDetailSnapshot["agentTrail"];
  readonly activities: TaskDetailSnapshot["activities"];
  readonly waitReason?: "tool" | "approval" | "input" | "dependency" | "unknown";
  readonly currentAction: string;
  /** Empty when the attempt has no recorded timestamp. */
  readonly lastActivityAt: string;
}

const WorkbenchReviewStep = Schema.Struct({
  stepId: Schema.String,
  dependsOn: Schema.Array(Schema.String),
  executor: Schema.String,
  reviewerId: Schema.optionalKey(Schema.String),
  assignedReviewerOnly: Schema.optionalKey(Schema.Boolean),
});
export type WorkbenchReviewStep = typeof WorkbenchReviewStep.Type;

const WorkbenchReviewTask = Schema.Struct({
  taskId: Schema.String,
  steps: Schema.Array(WorkbenchReviewStep),
  /**
   * Persisted on a graph whose dispatch record is complete from creation. Absent on tasks
   * pinned before consumption was recorded, so their absent records keep the structural
   * fallback rather than being read as "never dispatched".
   */
  consumptionRecording: Schema.optionalKey(Schema.Literal(true)),
});
export type WorkbenchReviewTask = typeof WorkbenchReviewTask.Type;

const WorkbenchStepStatus = Schema.Literals([
  "pending",
  "running",
  "succeeded",
  "waitingReview",
  "approved",
  "returned",
]);
export type WorkbenchStepStatus = typeof WorkbenchStepStatus.Type;

const WorkbenchStepRun = Schema.Struct({
  stepId: Schema.mutableKey(Schema.String),
  attempt: Schema.mutableKey(PositiveInt),
  status: Schema.mutableKey(WorkbenchStepStatus),
});
export type WorkbenchStepRun = typeof WorkbenchStepRun.Type;

const WorkbenchReviewRecord = Schema.Struct({
  taskId: Schema.mutableKey(Schema.String),
  stepId: Schema.mutableKey(Schema.String),
  // An approval belongs to the reviewed output attempt (D05).
  attempt: Schema.mutableKey(PositiveInt),
  status: Schema.mutableKey(Schema.Literals(["open", "invalidated", "approved", "returned"])),
  outputAttempts: Schema.mutableKey(
    Schema.optionalKey(Schema.Record(Schema.String, Schema.mutableKey(PositiveInt))),
  ),
  assignedReviewerId: Schema.mutableKey(Schema.String),
  // The effective assignee may differ from the pinned one. Acting as deputy does not transfer ownership.
  effectiveReviewerId: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  decidedByActorId: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  decidedAt: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  reason: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  returnToStepId: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  requestId: Schema.mutableKey(Schema.optionalKey(Schema.String)),
});
export type WorkbenchReviewRecord = typeof WorkbenchReviewRecord.Type;

const WorkbenchStepConsumption = Schema.Struct({
  attempt: PositiveInt,
  consumed: Schema.Array(
    Schema.Struct({ stepId: Schema.String, attempt: Schema.mutableKey(PositiveInt) }),
  ),
});

const WorkbenchTaskReviewState = Schema.Struct({
  task: Schema.mutableKey(WorkbenchReviewTask),
  stepRuns: Schema.mutableKey(Schema.Record(Schema.String, Schema.mutableKey(WorkbenchStepRun))),
  reviews: Schema.mutableKey(Schema.mutable(Schema.Array(WorkbenchReviewRecord))),
  // Which upstream outputs each step attempt actually read. Absent on tasks pinned before
  // consumption was recorded; those keep the structural return impact.
  consumedOutputs: Schema.mutableKey(
    Schema.optionalKey(Schema.Record(Schema.String, Schema.mutableKey(WorkbenchStepConsumption))),
  ),
  // Goal tasks pinned before assigned-reviewer-only gates still require the assignee.
  legacyGoal: Schema.mutableKey(Schema.optionalKey(Schema.Literal(true))),
  // Compare-and-set version for the whole task state.
  version: Schema.mutableKey(NonNegativeInt),
});
export type WorkbenchTaskReviewState = typeof WorkbenchTaskReviewState.Type;
export type WorkbenchStepConsumption = typeof WorkbenchStepConsumption.Type;

export const WorkbenchTaskReviewSnapshot = Schema.Struct({
  currentUserId: Schema.String.check(Schema.isMinLength(1)),
  task: WorkbenchTaskReviewState,
  // Older servers omit these fields. Preserve their review controls and hide the count badge.
  canOperate: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  actionableReviewCount: NonNegativeInt.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))),
});
export type WorkbenchTaskReviewSummary = Omit<typeof WorkbenchTaskReviewSnapshot.Type, "task">;

export interface TaskDetailSnapshot {
  readonly taskId: string;
  readonly title: string;
  readonly status: TaskDetailStatus;
  readonly workflowVersion: string;
  readonly planOrigin?: "workflow" | "goal";
  readonly deliverable?: string;
  readonly deliverableStepId?: string;
  readonly input?: Readonly<Record<string, string>>;
  readonly materialIds?: ReadonlyArray<string>;
  readonly completedSteps: number;
  readonly totalSteps: number;
  readonly agentTrail: {
    readonly available: boolean;
    readonly reason?: string;
    readonly reasonCode?: "unlinked" | "remote" | "not_connected";
  };
  readonly attemptEvidence?: ReadonlyArray<TaskDetailAttemptEvidence>;
  readonly stepAgentTrail?: Readonly<
    Record<string, { readonly attempt: number; readonly status: TaskDetailSnapshot["agentTrail"] }>
  >;
  readonly graph: {
    readonly steps: ReadonlyArray<{
      readonly id: string;
      readonly title: string;
      readonly agentName: string;
      readonly kind?: "execution" | "humanReview" | "delivery";
      readonly expectedOutput?: string;
      readonly attempt?: number;
      readonly lastActivityAt?: string;
      readonly status: TaskDetailStepStatus;
    }>;
    readonly edges: ReadonlyArray<{ readonly from: string; readonly to: string }>;
  };
  readonly activities: ReadonlyArray<{
    readonly id: string;
    readonly kind:
      | "step"
      | "review"
      | "dispatch"
      | "conversation"
      | "agenttrail"
      | "plan"
      | "delivery";
    readonly title: string;
    readonly time: string;
    readonly attempt?: number;
    readonly active?: boolean;
    readonly actor: string;
    readonly stepId: string | null;
  }>;
  readonly conversations: ReadonlyArray<{
    readonly scope: TaskDetailScope;
    readonly label: string;
  }>;
}
