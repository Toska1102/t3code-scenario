import {
  WorkbenchGoalLeafResult,
  type TaskDetailHistoryCursor,
  type WorkbenchGoalStepActivity,
  type WorkbenchGoalStepHistoryPage,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { locateGoalBlocks } from "../../../../packages/workbench-core/src/tasks/domain/GoalEvidence.ts";
import { currentGoalAttempt } from "../../../../packages/workbench-core/src/tasks/domain/GoalStatus.ts";
import { isCurrentOpenReview } from "../../../../packages/workbench-core/src/tasks/workbenchReview.ts";
import { GoalProject } from "./goalProjectLocation.ts";
import {
  GoalDatabase,
  GoalError,
  goalKey,
  openGoalStore,
  type GoalActivity,
  type GoalState,
} from "./WorkbenchGoalStore.ts";
import * as TaskDetailThreads from "./TaskDetailThreads.ts";
import { WorkbenchRuntimeReviews } from "./WorkbenchRuntimeReviews.ts";
import { attemptEvidence } from "./attemptEvidence.ts";

export interface GoalRoundRef {
  readonly roundId: string;
  readonly attempt: number;
}

export class GoalStepDetails extends Context.Service<
  GoalStepDetails,
  {
    readonly activity: (
      projectId: string,
      taskId: string,
      stepId: string,
      expectedAttempt?: number,
      historicalAttempt?: number,
      round?: GoalRoundRef,
    ) => Effect.Effect<WorkbenchGoalStepActivity, GoalError>;
    readonly history: (
      projectId: string,
      taskId: string,
      stepId: string,
      cursor?: TaskDetailHistoryCursor,
      expectedAttempt?: number,
      historicalAttempt?: number,
      allowMaterials?: boolean,
      round?: GoalRoundRef,
    ) => Effect.Effect<WorkbenchGoalStepHistoryPage, GoalError>;
  }
>()("t3/workbench/GoalStepDetails") {}

const missing = () =>
  new GoalError({
    status: 404,
    code: "not_found",
    message: "Goal step not found in this project.",
  });
const unavailable = (cause?: unknown) =>
  new GoalError({
    status: 503,
    code: "history_unavailable",
    message: "内部线程记录暂不可用，请重试。",
    cause,
  });
const stepChanged = () =>
  new GoalError({
    status: 409,
    code: "step_changed",
    message: "步骤尝试已变化，请刷新任务后重新查看。",
  });
const encodeBinding = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const isGoalError = Schema.is(GoalError);
const decodeLeafOutput = Schema.decodeUnknownOption(WorkbenchGoalLeafResult);

function recordedOutput(output: unknown) {
  if (typeof output === "string") return output;
  return Option.getOrUndefined(
    Option.map(decodeLeafOutput(output), (leaf) =>
      "blocks" in leaf ? locateGoalBlocks(leaf.blocks).text : leaf.text,
    ),
  );
}

function historicalBriefVersion(goal: GoalState, stepId: string, attempt: number) {
  const revisions = goal.messages.flatMap(({ adjustment }) =>
    adjustment?.outcome?.resultingPlanVersionId
      ? [{ request: adjustment.request, versionId: adjustment.outcome.resultingPlanVersionId }]
      : [],
  );
  // Older activities lack a plan ID. Only replans targeting this step can change its brief.
  return (
    revisions.findLast(({ request }) => request.stepId === stepId && request.attempt < attempt)
      ?.versionId ??
    revisions[0]?.request.planVersionId ??
    goal.execution?.workflowVersionId
  );
}

const make = Effect.gen(function* () {
  const { database } = yield* GoalDatabase;
  const projects = yield* GoalProject;
  const threads = yield* TaskDetailThreads.TaskDetailThreads;
  const runtimeReviews = yield* Effect.serviceOption(WorkbenchRuntimeReviews);
  const store = yield* Effect.try({ try: () => openGoalStore(database), catch: unavailable });
  const readStep = Effect.fn("GoalStepDetails.readStep")(function* (
    projectId: string,
    taskId: string,
    stepId: string,
    expectedAttempt?: number,
  ) {
    const goal = yield* Effect.try({
      try: () => store.get(taskId),
      catch: (cause) => (isGoalError(cause) ? cause : unavailable(cause)),
    });
    if (goal.projectId !== projectId) return yield* missing();
    const savedStep = goal.steps.find((entry) => entry.id === stepId);
    if (!savedStep) return yield* missing();
    const reviews = yield* Effect.try({
      try: () => Option.getOrUndefined(runtimeReviews)?.service.getTask(taskId),
      catch: unavailable,
    });
    const step = {
      ...savedStep,
      ...currentGoalAttempt(savedStep, reviews?.stepRuns[stepId]?.attempt),
    };
    if (expectedAttempt !== undefined && expectedAttempt !== step.attempt)
      return yield* stepChanged();
    const round = step.attempt === savedStep.attempt ? (step.clarifications?.length ?? 0) : 0;
    const saved = yield* Effect.try({
      try: () => store.leafActivity(taskId, stepId, step.attempt, round),
      catch: unavailable,
    });
    const binding = encodeBinding([
      round,
      saved?.key ?? null,
      saved?.activity.attempt ?? null,
      saved?.activity.turn ?? null,
    ]);
    return { goal, step, saved, binding, reviews };
  });
  /** Round-addressed read: serves an exact archived attempt without requiring the live step,
   *  so a step the new plan dropped stays readable in its own round. */
  const readArchived = Effect.fn("GoalStepDetails.readArchived")(function* (
    projectId: string,
    taskId: string,
    stepId: string,
    round: GoalRoundRef,
  ) {
    const goal = yield* Effect.try({
      try: () => store.get(taskId),
      catch: (cause) => (isGoalError(cause) ? cause : unavailable(cause)),
    });
    if (goal.projectId !== projectId) return yield* missing();
    const roundMeta = goal.rounds?.find((entry) => entry.roundId === round.roundId);
    const stored = store.roundSnapshot(taskId, round.roundId);
    if (!roundMeta && !stored) return yield* missing();
    // The attempt must belong to this exact archived round: read the frozen leaf key rather
    // than trusting the requested ordinal. Pre-metadata rounds use their positive result
    // provenance attempt, never a live or foreign attempt.
    let saved: { readonly key: string; readonly activity: GoalActivity } | undefined;
    if (stored) {
      const frozen = stored.leafKeys?.[stepId];
      if (!frozen || frozen.attempt !== round.attempt) return yield* missing();
      saved = store.roundActivity(taskId, frozen.key);
    } else {
      const provenance = goal.conversation?.findLast(
        (entry) =>
          entry.role === "assistant" &&
          entry.resultProvenance?.planVersionId === roundMeta!.planVersionId,
      );
      const reconstructed = provenance?.resultProvenance?.attempts?.find(
        (entry) => entry.stepId === stepId,
      );
      if (!reconstructed || reconstructed.attempt !== round.attempt) return yield* missing();
      saved = store.leafActivity(taskId, stepId, round.attempt);
    }
    if (!saved) return yield* missing();
    const reviews = yield* Effect.try({
      try: () => Option.getOrUndefined(runtimeReviews)?.service.getTask(taskId),
      catch: unavailable,
    });
    const step: GoalState["steps"][number] = {
      id: stepId,
      nodeId: "",
      input: "",
      dependsOn: [],
      expectedOutput: "",
      taskType: "",
      status: saved.activity.preProviderFailure ? "failed" : "succeeded",
      attempt: round.attempt,
    };
    const binding = encodeBinding([
      round.roundId,
      round.attempt,
      saved.key,
      saved.activity.attempt ?? null,
      saved.activity.turn ?? null,
    ]);
    return { goal, step, saved, binding, reviews };
  });
  const readEarlier = Effect.fn("GoalStepDetails.readEarlier")(function* (
    taskId: string,
    stepId: string,
    currentAttempt: number,
    historicalAttempt: number,
  ) {
    if (historicalAttempt >= currentAttempt) return yield* missing();
    const saved = yield* Effect.try({
      try: () => store.leafActivity(taskId, stepId, historicalAttempt),
      catch: unavailable,
    });
    if (!saved) return yield* missing();
    return saved;
  });
  return GoalStepDetails.of({
    activity: Effect.fn("GoalStepDetails.activity")(
      function* (projectId, taskId, stepId, expectedAttempt, historicalAttempt, round) {
        const pinned = round
          ? yield* readArchived(projectId, taskId, stepId, round)
          : yield* readStep(projectId, taskId, stepId, expectedAttempt);
        const older =
          round !== undefined || historicalAttempt === undefined
            ? undefined
            : yield* readEarlier(taskId, stepId, pinned.step.attempt, historicalAttempt);
        const savedActivity = older ?? pinned.saved;
        const turn = savedActivity?.activity.turn;
        const readActivity = threads.activity;
        const thread =
          turn?.threadId &&
          turn.turnId &&
          turn.environment === undefined &&
          (older !== undefined ||
            !(pinned.step.status === "running" && savedActivity?.activity.failed)) &&
          pinned.goal.executionContext &&
          readActivity
            ? yield* projects.find(projectId, pinned.goal.executionContext.project).pipe(
                Effect.flatMap((nativeProjectId) =>
                  nativeProjectId
                    ? readActivity({
                        projectId: nativeProjectId,
                        threadId: turn.threadId,
                        turnId: turn.turnId,
                        environmentId: null,
                        stepId,
                      })
                    : Effect.undefined,
                ),
                Effect.orElseSucceed(() => undefined),
              )
            : undefined;
        const latest = round
          ? pinned
          : yield* readStep(projectId, taskId, stepId, pinned.step.attempt);
        if (latest.binding !== pinned.binding) return yield* stepChanged();
        const roleMemory = yield* Effect.try({
          try: () => store.leafRoleMemory(taskId, stepId, historicalAttempt ?? pinned.step.attempt),
          catch: unavailable,
        });
        const details = (
          input: Parameters<typeof attemptEvidence>[0],
        ): WorkbenchGoalStepActivity => ({
          ...attemptEvidence(input),
          ...(roleMemory && { roleMemory }),
        });
        if (older && historicalAttempt !== undefined) {
          const failure = older.activity.preProviderFailure;
          const recordedAt =
            failure?.time ??
            Option.getOrUndefined(
              Option.map(DateTime.make(turn?.startedAt ?? ""), DateTime.formatIso),
            );
          return details({
            stepId,
            attempt: historicalAttempt,
            status: failure ? "failed" : "superseded",
            ...(thread && { thread }),
            environmentId: turn?.environment ?? null,
            journal: recordedAt
              ? [
                  {
                    id: older.key,
                    kind: "step",
                    title: failure?.message ?? "历史执行记录",
                    time: recordedAt,
                    actor: "T3",
                    stepId,
                  },
                ]
              : [],
          });
        }
        const { goal, step, saved, reviews } = latest;
        const awaitingReview = reviews?.reviews.some(
          (review) =>
            isCurrentOpenReview(reviews, review) &&
            review.outputAttempts?.[stepId] === step.attempt,
        );
        const waitingOnDependency = step.dependsOn.some(
          (id) =>
            goal.steps.find((entry) => entry.id === id)?.status !== "succeeded" ||
            reviews?.task.steps.some(
              (gate) =>
                gate.reviewerId &&
                gate.dependsOn.includes(id) &&
                reviews?.stepRuns[gate.stepId]?.status !== "approved",
            ),
        );
        const status =
          step.status === "succeeded"
            ? "done"
            : goal.status === "cancelled"
              ? "cancelled"
              : step.status === "waiting_input"
                ? "waiting-input"
                : step.status === "waiting_review"
                  ? "waiting-review"
                  : step.status;
        const waitReason =
          status === "waiting-input"
            ? "input"
            : status === "waiting-review" ||
                (awaitingReview && status === "done" && goal.status !== "cancelled")
              ? "approval"
              : status === "pending" && waitingOnDependency
                ? "dependency"
                : undefined;
        const currentTurn = status === "running" && saved?.activity.failed ? undefined : turn;
        const recordedAt = Option.map(
          DateTime.make(currentTurn?.startedAt ?? ""),
          DateTime.formatIso,
        );
        return details({
          stepId,
          attempt: step.attempt,
          status,
          ...(waitReason && { waitReason }),
          ...(thread && currentTurn && { thread }),
          environmentId: currentTurn?.environment ?? null,
          journal:
            saved && currentTurn?.threadId
              ? [
                  {
                    id: `${saved.key}/${saved.activity.attempt}/${step.status}`,
                    kind: "step",
                    title: `内部线程运行 · ${step.status}`,
                    time: Option.getOrElse(
                      recordedAt,
                      () => thread?.lastActivityAt ?? "时间未记录",
                    ),
                    actor: "T3",
                    stepId,
                  },
                ]
              : [],
        });
      },
    ),
    history: Effect.fn("GoalStepDetails.history")(
      function* (
        projectId,
        taskId,
        stepId,
        cursor,
        expectedAttempt,
        historicalAttempt,
        allowMaterials,
        round,
      ) {
        const {
          goal,
          step,
          saved: current,
          binding: pinnedBinding,
        } = round
          ? yield* readArchived(projectId, taskId, stepId, round)
          : yield* readStep(projectId, taskId, stepId, expectedAttempt);
        // The archived attempt is addressed by the selected round; otherwise it is the
        // older attempt the caller named on the live step.
        const archiveAttempt = round ? round.attempt : historicalAttempt;
        const saved =
          round !== undefined || historicalAttempt === undefined
            ? current
            : yield* readEarlier(taskId, stepId, step.attempt, historicalAttempt);
        const attemptDetails = yield* Effect.try({
          try: () => {
            if (cursor || !saved) return {};
            const { activity } = saved;
            const sentInput =
              activity.turn && (allowMaterials || !activity.materialIds?.length)
                ? activity.sentInput
                : undefined;
            if (archiveAttempt === undefined)
              return sentInput === undefined ? {} : { attemptDetails: { sentInput } };
            const { planVersionId } = activity;
            const version = planVersionId ?? historicalBriefVersion(goal, stepId, archiveAttempt);
            const input =
              version === undefined
                ? undefined
                : store.pinnedPlan(goal, version)?.steps.find((entry) => entry.id === stepId)
                    ?.input;
            const delivery = store.leafDelivery(goal, stepId, archiveAttempt);
            const output = delivery?.output ?? recordedOutput(activity.output);
            const handoff = delivery?.handoff;
            const failureSummary = saved.activity.preProviderFailure?.message;
            return {
              attemptDetails: {
                ...(input !== undefined && { input }),
                ...(sentInput !== undefined && { sentInput }),
                ...(planVersionId !== undefined && { planVersionId }),
                ...(handoff && {
                  handoff: {
                    ...handoff,
                    evidence: handoff.evidence.map(({ stance, reference }) => ({
                      stance,
                      reference,
                    })),
                  },
                }),
                ...(output !== undefined && { output }),
                ...(failureSummary !== undefined && { failureSummary }),
              },
            };
          },
          catch: unavailable,
        });
        if (!saved?.activity.turn?.threadId) {
          if (cursor) return yield* missing();
          return { messages: [], nextCursor: null, ...attemptDetails };
        }
        if (!goal.executionContext) return yield* unavailable();
        const nativeProjectId = yield* projects
          .find(goal.projectId, goal.executionContext.project)
          .pipe(Effect.mapError(unavailable));
        if (!nativeProjectId) return yield* unavailable();
        const target = {
          projectId: nativeProjectId,
          threadId: saved.activity.turn.threadId,
          environmentId: saved.activity.turn.environment ?? null,
        };
        const binding = encodeBinding([
          projectId,
          taskId,
          stepId,
          archiveAttempt ?? step.attempt,
          saved.key,
          saved.activity.attempt,
          goalKey(saved.activity.turn.turnId),
          target,
        ]);
        if (cursor && (cursor.stepIndex !== 0 || cursor.binding !== binding))
          return yield* missing();
        const page = yield* threads
          .history(target, cursor?.afterPosition)
          .pipe(Effect.mapError(unavailable));
        const latest = round
          ? { binding: pinnedBinding }
          : yield* readStep(projectId, taskId, stepId, step.attempt);
        if (latest.binding !== pinnedBinding) return yield* stepChanged();
        return {
          ...attemptDetails,
          messages: page.messages,
          nextCursor:
            page.nextPosition === null
              ? null
              : { stepIndex: 0, afterPosition: page.nextPosition, binding },
        };
      },
    ),
  });
});

export const layer = Layer.effect(GoalStepDetails, make);
