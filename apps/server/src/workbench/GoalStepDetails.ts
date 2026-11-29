import type {
  TaskDetailHistoryCursor,
  TaskDetailHistoryPage,
  WorkbenchGoalStepActivity,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { GoalProject } from "./goalProjectLocation.ts";
import { GoalDatabase, GoalError, openGoalStore } from "./WorkbenchGoalStore.ts";
import * as TaskDetailThreads from "./TaskDetailThreads.ts";
import { agentTrailAvailability } from "./agentTrailAvailability.ts";

export class GoalStepDetails extends Context.Service<
  GoalStepDetails,
  {
    readonly activity: (
      projectId: string,
      taskId: string,
      stepId: string,
      expectedAttempt?: number,
    ) => Effect.Effect<WorkbenchGoalStepActivity, GoalError>;
    readonly history: (
      projectId: string,
      taskId: string,
      stepId: string,
      cursor?: TaskDetailHistoryCursor,
      expectedAttempt?: number,
    ) => Effect.Effect<TaskDetailHistoryPage, GoalError>;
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
const encodeBinding = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const isGoalError = Schema.is(GoalError);

const make = Effect.gen(function* () {
  const { database } = yield* GoalDatabase;
  const projects = yield* GoalProject;
  const threads = yield* TaskDetailThreads.TaskDetailThreads;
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
    const step = goal.steps.find((entry) => entry.id === stepId);
    if (!step) return yield* missing();
    if (expectedAttempt !== undefined && expectedAttempt !== step.attempt)
      return yield* new GoalError({
        status: 409,
        code: "step_changed",
        message: "步骤尝试已变化，请刷新任务后重新查看。",
      });
    const saved = yield* Effect.try({
      try: () => store.leafActivity(taskId, stepId, step.attempt, step.clarifications?.length ?? 0),
      catch: unavailable,
    });
    return { goal, step, saved };
  });
  return GoalStepDetails.of({
    activity: Effect.fn("GoalStepDetails.activity")(
      function* (projectId, taskId, stepId, expectedAttempt) {
        const { goal, step, saved } = yield* readStep(projectId, taskId, stepId, expectedAttempt);
        const turn = saved?.activity.turn;
        const startedAt = turn?.startedAt;
        const readActivity = threads.activity;
        const activity =
          turn?.threadId &&
          turn.turnId &&
          turn.environment === undefined &&
          goal.executionContext &&
          readActivity
            ? yield* projects.find(goal.projectId, goal.executionContext.project).pipe(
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
        return {
          stepId,
          attempt: step.attempt,
          agentTrail:
            activity?.external.status === "linked"
              ? { available: true }
              : agentTrailAvailability(
                  turn?.environment !== undefined
                    ? "remote"
                    : (activity?.external.status ?? "unlinked"),
                ),
          activities: [
            ...(saved && turn?.threadId
              ? [
                  {
                    id: `${saved.key}/${saved.activity.attempt}/${step.status}`,
                    kind: "step" as const,
                    title: step.message ?? `内部线程运行 · ${step.status}`,
                    time:
                      startedAt === undefined
                        ? "时间未记录"
                        : DateTime.formatIso(DateTime.makeUnsafe(startedAt)),
                    actor: "T3",
                    stepId,
                  },
                ]
              : []),
            ...(activity?.native ?? []),
            ...(activity?.external.activities ?? []),
          ],
        };
      },
    ),
    history: Effect.fn("GoalStepDetails.history")(
      function* (projectId, taskId, stepId, cursor, expectedAttempt) {
        const { goal, step, saved } = yield* readStep(projectId, taskId, stepId, expectedAttempt);
        if (!saved?.activity.turn?.threadId) {
          if (cursor) return yield* missing();
          return { messages: [], nextCursor: null };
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
          step.attempt,
          saved.key,
          saved.activity.attempt,
          target,
        ]);
        if (cursor && (cursor.stepIndex !== 0 || cursor.binding !== binding))
          return yield* missing();
        const page = yield* threads
          .history(target, cursor?.afterPosition)
          .pipe(Effect.mapError(unavailable));
        return {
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
