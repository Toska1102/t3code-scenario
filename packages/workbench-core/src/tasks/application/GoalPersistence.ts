import {
  type ModelSelection,
  type SubmitWorkbenchGoal,
  type WorkbenchGoalBlock,
  type WorkbenchGoalDetail,
  type WorkbenchGoalDraft,
  type WorkbenchGoalHandoff,
  type WorkbenchGoalMessage,
  type WorkbenchGoalPlan,
  type WorkbenchGoalRunPayload,
  type WorkbenchGoalSnapshot,
  type WorkbenchPinnedGoalPlan,
  WorkbenchGoalReviewRequirements,
} from "@t3tools/contracts";
import type { OrganizationDraft } from "@t3tools/contracts/workbenchOrganization";
import { hashTelemetryId } from "@t3tools/shared/telemetryId";
import * as Context from "effect/Context";
import type * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import type {
  adjustmentChatMessage,
  goalBlockerNotice,
  goalChatNotice,
} from "../../projects/domain/ProjectChat.ts";
import type { RoleMemorySourceEvent } from "../../teams/application/RoleMemoryLearning.ts";
import type { RoleMemoryRevision } from "../../teams/domain/RoleMemory.ts";
import type { GoalAdjustment } from "../domain/GoalAdjustment.ts";
import type { WorkbenchReviewRecord } from "../workbenchReview.ts";
import type { WorkbenchContextReceipt } from "./ContextBudget.ts";
import type { createGoalReviews } from "./GoalReviews.ts";

export class GoalError extends Schema.TaggedError<GoalError>()("GoalError", {
  status: Schema.Number,
  code: Schema.String,
  message: Schema.String,
  currentPlanVersionId: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {}

const isGoalError = Schema.is(GoalError);
export const storageFailure = (cause: unknown) =>
  isGoalError(cause)
    ? cause
    : new GoalError({
        status: 500,
        code: "storage_failed",
        message: "Goal storage failed. Retry in this conversation; saved outputs will be reused.",
        cause,
      });

export interface GoalContext {
  readonly teamId: string;
  readonly revision: number;
  readonly project: string | null;
  readonly organization: typeof OrganizationDraft.Type;
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

/**
 * A frozen round plus the internal exact leaf-activity keys per archived step. The keys are
 * stripped from the public read and let a round-addressed step read resolve only that round's
 * own attempt even when a step id or attempt ordinal recurs in another round.
 */
export type WorkbenchGoalRoundSnapshot = WorkbenchGoalDetail & {
  readonly leafKeys?: Readonly<Record<string, { readonly attempt: number; readonly key: string }>>;
};

export interface GoalState extends Omit<Mutable<WorkbenchGoalSnapshot>, "steps"> {
  steps: Array<
    Mutable<Omit<WorkbenchGoalSnapshot["steps"][number], "handoff">> & {
      handoff?: WorkbenchGoalHandoff;
      blocks?: readonly WorkbenchGoalBlock[];
    }
  >;
  projectId: string;
  actor: string;
  round: number;
  revision: number;
  rootThread?: string;
  chatRoot?: { readonly id: string; readonly name: string };
  executionContext?: GoalContext;
  rework?: Record<string, { review: WorkbenchReviewRecord; output?: string }>;
  evidenceRecoveryAttempts?: Record<string, number>;
  planSaved: boolean;
  pendingResult?: {
    text: string;
    actorId: string;
    outputVersion?: string;
    blockerEvent?: readonly [number, "pending_delivery", number];
  };
  retryDelivery?: boolean;
  reviewVersion?: number;
  runIds?: Record<string, string>;
  runIntents?: Record<string, typeof WorkbenchGoalRunPayload.Type>;
  adjustmentRunKey?: string;
  recoveryRunKey?: string;
  /** Engine runs cancelled for a replan pause, so the driver does not read them as a task cancel. */
  replanStoppedRuns?: Record<string, true>;
  /** The last completed restore, so an exact cancel replay returns the same receipt. */
  taskRestoreReceipt?: { readonly requestId: string; readonly at: string };
  failedRun?: { readonly runId: string; readonly messageCount: number };
  goalBlocker?: {
    readonly runId: string;
    readonly cycle: number;
    notice?: NonNullable<ReturnType<typeof goalBlockerNotice>>;
  };
  /** The key of the execution round currently running, when it is not the first one. */
  roundKey?: string;
  /** The last locked replan receipt, kept so a lost launch receipt reads back its round. */
  lastReplanConfirmation?: NonNullable<WorkbenchGoalSnapshot["taskReplan"]>["confirmation"];
  /** Run keys retired by a locked replan; their late cancels must never cancel the task. */
  retiredRoundKeys?: readonly string[];
  /** The latest planning-run key while a paused replan is still generating its preview. */
  replanPlanRunKey?: string;
  taskChangeReceipts?: Record<string, { fingerprint: string; pause: "pausing" | "paused" }>;
  /** Materials a replanned round locked; absent keeps legacy first-plan hashing. */
  planMaterials?: readonly string[];
  /** The plan a paused replan would run, kept with the task so a restart can adopt it. */
  replanPreview?: {
    readonly planVersionId: string;
    readonly steps: readonly WorkbenchGoalPlan["steps"][number][];
    readonly materialIds?: readonly string[];
  };
  messages: Array<{
    requestId: string;
    text: string;
    handled: boolean;
    planningInput?: boolean;
    followupAttempt?: number;
    adjustment?: GoalAdjustment;
    actorId?: string;
    materialIds?: readonly string[];
    /** Message-scoped attachments stay out of the task's shared material list. */
    messageScopedMaterials?: true;
    allowMaterials?: boolean;
    reviewRequirements?: WorkbenchGoalReviewRequirements;
    focus?: { readonly stepId: string; readonly attempt: number } | undefined;
  }>;
}

export const sameGoalReviewRequirements = Schema.toEquivalence(
  Schema.UndefinedOr(WorkbenchGoalReviewRequirements),
);

export function recordGoalMessage(state: GoalState, entry: WorkbenchGoalMessage) {
  const conversation = state.conversation ?? [
    { id: "goal", role: "user", text: state.goal, actorId: state.actor } as const,
  ];
  if (!conversation.some((message) => message.id === entry.id))
    state.conversation = [...conversation, entry];
}

export const followupKey = (taskId: string, requestId: string, attempt = 1) =>
  `workbench-goal/${taskId}/message/${goalKey(requestId)}${attempt === 1 ? "" : `/retry/${attempt}`}`;

export function pendingFollowup(state: GoalState, key: string) {
  return state.messages.find(
    (message) =>
      !message.handled &&
      key === followupKey(state.taskId, message.requestId, message.followupAttempt),
  );
}

export interface GoalActivity {
  turn?: {
    readonly threadId: string;
    readonly turnId: string;
    readonly environment?: string | undefined;
    readonly startedAt?: number | undefined;
    readonly failed?: string | undefined;
  };
  output?: Schema.Json;
  failed?: boolean;
  preProviderFailure?: { readonly message: string; readonly time: string };
  attempt: number;
  materialIds?: readonly string[];
  coldRebuild?: boolean;
  startModel?: {
    readonly instanceId: string;
    readonly model: string;
    readonly options?: ModelSelection["options"];
  };
  memoryRevision?: number;
  planVersionId?: string | undefined;
  /** The provider's own start timestamp for this exact attempt, when it actually started. */
  providerStartedAt?: string;
  sentInput?: string;
  registeredHandoff?: WorkbenchGoalHandoff;
}

export function legacyRoundProvenance(
  task: GoalState,
  round: NonNullable<GoalState["rounds"]>[number],
) {
  if (
    task.execution?.workflowVersionId === round.planVersionId ||
    task.rounds?.some(
      (entry) => entry.roundId !== round.roundId && entry.planVersionId === round.planVersionId,
    )
  )
    return undefined;
  return task.conversation?.findLast(
    (entry) =>
      entry.role === "assistant" && entry.resultProvenance?.planVersionId === round.planVersionId,
  );
}

export const goalKey = (value: unknown) => hashTelemetryId(JSON.stringify(value));
export const goalTaskId = (projectId: string, requestId: string) =>
  goalKey(["workbench-goal", projectId, requestId]);

export function goalPlanSnapshot(
  state: GoalState,
  context: GoalContext | undefined,
  plannedSteps: readonly WorkbenchGoalPlan["steps"][number][] = state.steps,
  plannedMaterials?: readonly string[] | undefined,
) {
  const { goal, reviewRequirements } = state;
  const materials =
    plannedMaterials === undefined
      ? state.planMaterials?.length
        ? state.planMaterials
        : state.draft && state.materialIds?.length
          ? state.materialIds
          : undefined
      : plannedMaterials.length
        ? plannedMaterials
        : undefined;
  const steps: WorkbenchGoalPlan["steps"] = plannedSteps.map(
    ({ id, nodeId, input, dependsOn, expectedOutput, taskType, reviewRuleIds, reviewRules }) => ({
      id,
      nodeId,
      input,
      dependsOn,
      expectedOutput,
      taskType,
      ...(reviewRuleIds !== undefined && { reviewRuleIds }),
      ...(reviewRules !== undefined && { reviewRules }),
    }),
  );
  return JSON.stringify({
    goal,
    context,
    steps,
    reviewRequirements,
    ...(materials && { materials }),
  });
}

export interface GoalRepository {
  get(taskId: string): GoalState;
  hasGoalNotice(...notice: Parameters<typeof goalChatNotice>): boolean;
  recordGoalNotice(...notice: Parameters<typeof goalChatNotice>): void;
  recordAdjustment(...adjustment: Parameters<typeof adjustmentChatMessage>): void;
  context(projectId: string): GoalContext;
  roleMemory(
    projectId: string,
    teamId: string,
    nodeId: string,
    revision?: number,
  ): RoleMemoryRevision | undefined;
  pinPlanCandidate(
    state: GoalState,
    context: GoalContext,
    steps: readonly WorkbenchGoalPlan["steps"][number][],
    materialIds: readonly string[] | undefined,
  ): string;
  pinPlan(state: GoalState, context: GoalContext): string;
  pinnedPlan(state: GoalState, versionId?: string): WorkbenchPinnedGoalPlan | undefined;
  verifyPlan(state: GoalState): void;
  byRequest(projectId: string, requestId: string): GoalState | undefined;
  create(
    projectId: string,
    actor: string,
    input: typeof SubmitWorkbenchGoal.Type,
    authorize: (state: GoalState) => void,
    draft?: WorkbenchGoalDraft,
  ): GoalState;
  mutate(taskId: string, change: (state: GoalState) => void): GoalState;
  pending(): readonly string[];
  pendingTaskReplanStops(): readonly string[];
  saveContextReceipt(
    taskId: string,
    key: string,
    attempt: number,
    receipt: WorkbenchContextReceipt,
  ): void;
  failContextReceipt(
    taskId: string,
    key: string,
    attempt: number,
    failure: NonNullable<WorkbenchContextReceipt["failure"]>,
  ): void;
  recordContextUsage(
    taskId: string,
    key: string,
    attempt: number,
    usage: NonNullable<WorkbenchContextReceipt["usage"]>,
  ): void;
  hasFailedEvidenceBinding(taskId: string, stepId: string, attempt: number): boolean;
  leafRoleMemory(
    taskId: string,
    stepId: string,
    attempt: number,
  ): WorkbenchContextReceipt["roleMemory"];
  contextReceipts(
    taskId: string,
  ): readonly (WorkbenchContextReceipt & { activityKey: string; attempt: number })[];
  activity(taskId: string, key: string): GoalActivity;
  leafActivity(
    taskId: string,
    stepId: string,
    attempt: number,
    clarificationRound?: number,
    planVersionId?: string,
  ): { key: string; activity: GoalActivity } | undefined;
  leafDelivery(
    task: GoalState,
    stepId: string,
    attempt: number,
  ):
    | {
        output?: string | undefined;
        blocks?: readonly WorkbenchGoalBlock[] | undefined;
        handoff?: WorkbenchGoalHandoff | undefined;
      }
    | undefined;
  saveActivity(taskId: string, key: string, activity: GoalActivity): void;
  saveLeafDelivery(taskId: string, step: GoalState["steps"][number]): void;
  roundSnapshot(taskId: string, roundId: string): WorkbenchGoalRoundSnapshot | undefined;
  saveRoundSnapshot(taskId: string, roundId: string, snapshot: WorkbenchGoalRoundSnapshot): void;
  roundActivity(taskId: string, key: string): { key: string; activity: GoalActivity } | undefined;
  persistActivity(
    taskId: string,
    key: string,
    activity: GoalActivity,
    rootThread?: string,
    runKey?: string,
  ): boolean;
  complete(
    taskId: string,
    prepare: (state: GoalState) => {
      readonly resultId: string;
      readonly replace: boolean;
      readonly events: readonly RoleMemorySourceEvent[];
    },
  ): readonly string[];
}

export class GoalPersistence extends Context.Service<
  GoalPersistence,
  {
    readonly store: GoalRepository;
    readonly review: ReturnType<typeof createGoalReviews>;
    readonly roleMemoryEvents: PubSub.PubSub<string>;
    readonly isRetryableFailure: (cause: unknown) => boolean;
  }
>()("@t3tools/workbench-core/tasks/application/GoalPersistence") {}
