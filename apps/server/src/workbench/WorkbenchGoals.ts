import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import type {
  WorkbenchGoalSnapshot,
  WorkbenchPinnedGoalPlan,
  SubmitWorkbenchGoal,
  SendWorkbenchGoalMessage,
} from "@t3tools/contracts";
import { GoalError } from "./WorkbenchGoalStore.ts";
import { GoalExecution } from "./WorkbenchGoalExecution.ts";
import { Workflows } from "../workflows/Workflows.ts";

export class WorkbenchGoals extends Context.Service<
  WorkbenchGoals,
  {
    readonly submit: (
      projectId: string,
      actor: string,
      input: typeof SubmitWorkbenchGoal.Type,
      access?: { readonly allowMaterials: boolean },
    ) => Effect.Effect<{ taskId: string }, GoalError>;
    readonly get: (
      projectId: string,
      taskId: string,
    ) => Effect.Effect<WorkbenchGoalSnapshot, GoalError>;
    readonly pinnedPlan: (
      projectId: string,
      taskId: string,
    ) => Effect.Effect<WorkbenchPinnedGoalPlan, GoalError>;
    readonly message: (
      projectId: string,
      taskId: string,
      actor: string,
      input: typeof SendWorkbenchGoalMessage.Type,
      access?: { readonly allowMaterials: boolean },
    ) => Effect.Effect<{ taskId: string }, GoalError>;
    readonly retryDelivery: (projectId: string, taskId: string) => Effect.Effect<void, GoalError>;
    readonly wakePending: Effect.Effect<void>;
    readonly awaitIdle: (taskId: string) => Effect.Effect<void>;
  }
>()("t3/workbench/WorkbenchGoals") {}

const controlData = Schema.Struct({ messages: Schema.Number, reviewVersion: Schema.Number });
const controlRequest = Schema.Struct({ data: controlData });

const make = Effect.gen(function* () {
  const execution = yield* GoalExecution;
  const workflows = yield* Workflows;
  const scope = yield* Scope.Scope;
  const active = new Map<string, Deferred.Deferred<void>>();
  const dirty = new Set<string>();
  const wake = Effect.fn("WorkbenchGoals.wake")(function* (taskId: string) {
    if (active.has(taskId)) {
      dirty.add(taskId);
      return;
    }
    const idle = Deferred.makeUnsafe<void>();
    active.set(taskId, idle);
    const drive = Effect.gen(function* () {
      do {
        dirty.delete(taskId);
        const state = yield* execution.state(taskId);
        if (state.result && !state.messages.some((message) => !message.handled)) return;
        const intent = yield* execution.prepareRun(taskId);
        const { runId } = yield* workflows.start(intent.name, intent.payload, {
          idempotencyKey: intent.payload.key,
          version: intent.version,
        });
        yield* execution.attachRun(taskId, intent.payload.key, runId);
        const current = (yield* workflows.get(runId)).run;
        if (current.retired)
          return yield* execution.fail(
            taskId,
            "The exact pinned executor is no longer registered. Restore that version before resuming.",
          );
        const settled = yield* workflows.waitFor(
          runId,
          (run) => run.status === "waiting" || run.status === "paused" || run.endedAt !== null,
        );
        if (settled.retired)
          return yield* execution.fail(
            taskId,
            "The exact pinned executor is no longer registered. Restore that version before resuming.",
          );
        if (settled.status === "paused") {
          yield* workflows.resume(runId);
          yield* workflows.waitFor(
            runId,
            (run) => run.status === "waiting" || run.status === "paused" || run.endedAt !== null,
          );
        } else if (settled.endedAt === null) {
          const question = (yield* workflows.questions).find(
            (entry) => entry.runId === runId && entry.name.startsWith("goal-control/"),
          );
          if (question && Schema.is(controlRequest)(question.request)) {
            const changed = yield* execution.changed(taskId, question.request.data.reviewVersion);
            if (changed) {
              yield* workflows.answer(
                runId,
                question.name,
                { choice: "continue" },
                { label: state.actor },
              );
              yield* workflows.waitFor(
                runId,
                (run) =>
                  (run.status === "waiting" && run.detail !== question.name) ||
                  run.status === "paused" ||
                  run.endedAt !== null,
              );
            }
          }
        }
      } while (dirty.has(taskId));
    }).pipe(
      Effect.catch((error) => execution.fail(taskId, error.message).pipe(Effect.ignore)),
      Effect.ensuring(
        Effect.sync(() => {
          active.delete(taskId);
        }).pipe(Effect.andThen(Deferred.succeed(idle, undefined))),
      ),
    );
    yield* Effect.forkIn(drive, scope);
  });
  const wakePending = execution.pending.pipe(
    Effect.flatMap((ids) => Effect.forEach(ids, wake, { discard: true })),
    Effect.catch((error) => Effect.logError("Could not recover pending goals", error)),
  );
  yield* wakePending;
  return WorkbenchGoals.of({
    get: execution.get,
    pinnedPlan: execution.pinnedPlan,
    submit: Effect.fn("WorkbenchGoals.submit")(function* (projectId, actor, input, access) {
      const task = yield* execution.submit(projectId, actor, input, access);
      const state = yield* execution.state(task.taskId);
      if (state.status !== "completed" && state.status !== "waiting_input")
        yield* wake(task.taskId);
      return task;
    }),
    message: Effect.fn("WorkbenchGoals.message")(
      function* (projectId, taskId, actor, input, access) {
        const task = yield* execution.message(projectId, taskId, actor, input, access);
        yield* wake(taskId);
        return task;
      },
    ),
    retryDelivery: Effect.fn("WorkbenchGoals.retryDelivery")(function* (projectId, taskId) {
      yield* execution.retryDelivery(projectId, taskId);
      yield* wake(taskId);
    }),
    wakePending,
    awaitIdle: Effect.fn("WorkbenchGoals.awaitIdle")((taskId) =>
      Effect.suspend(() => {
        const idle = active.get(taskId);
        return idle ? Deferred.await(idle) : Effect.void;
      }),
    ),
  });
});

export const layer = Layer.effect(WorkbenchGoals, make);
