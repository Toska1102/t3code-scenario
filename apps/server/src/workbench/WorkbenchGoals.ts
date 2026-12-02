import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import type {
  WorkbenchGoalDetail,
  WorkbenchGoalEvidenceRead,
  ReadWorkbenchGoalEvidence,
  WorkbenchPinnedGoalPlan,
  SubmitWorkbenchGoal,
  SendWorkbenchDirectGoalMessage,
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
    ) => Effect.Effect<WorkbenchGoalDetail, GoalError>;
    readonly pinnedPlan: (
      projectId: string,
      taskId: string,
      versionId?: string,
    ) => Effect.Effect<WorkbenchPinnedGoalPlan, GoalError>;
    readonly createDraft: GoalExecution["Service"]["createDraft"];
    readonly updateDraft: GoalExecution["Service"]["updateDraft"];
    readonly preview: (projectId: string, taskId: string) => Effect.Effect<void, GoalError>;
    readonly start: GoalExecution["Service"]["start"];
    readonly message: (
      projectId: string,
      taskId: string,
      actor: string,
      input: typeof SendWorkbenchDirectGoalMessage.Type,
      access?: { readonly allowMaterials: boolean },
    ) => Effect.Effect<{ taskId: string }, GoalError>;
    readonly adjust: GoalExecution["Service"]["adjust"];
    readonly readEvidence: (
      projectId: string,
      taskId: string,
      actor: string,
      request: ReadWorkbenchGoalEvidence,
      access?: { readonly allowMaterials: boolean },
    ) => Effect.Effect<WorkbenchGoalEvidenceRead, GoalError>;
    readonly retryDelivery: (projectId: string, taskId: string) => Effect.Effect<void, GoalError>;
    readonly cancelWaiting: (
      projectId: string,
      taskId: string,
    ) => Effect.Effect<boolean, GoalError>;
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
      type Intent = NonNullable<Effect.Success<ReturnType<typeof execution.prepareRun>>>;
      const start = (intent: Intent) =>
        workflows
          .start(intent.name, intent.payload, {
            idempotencyKey: intent.payload.key,
            version: intent.version,
          })
          .pipe(
            Effect.tap(({ runId }) => execution.attachRun(taskId, intent.payload.key, runId)),
            Effect.flatMap(({ runId }) => workflows.get(runId)),
            Effect.map(({ run }) => run),
          );
      do {
        dirty.delete(taskId);
        if ((yield* execution.state(taskId)).status === "cancelled") return;
        let intent = yield* execution.prepareRun(taskId);
        if (!intent) continue;
        const previous =
          !intent.followup || intent.runId === undefined
            ? undefined
            : (yield* workflows.get(intent.runId)).run;
        if (previous?.status === "cancelled")
          return yield* execution.cancel(taskId, intent.payload.key, previous.runId);
        if (intent.followup && previous && previous.endedAt !== null) {
          intent = yield* execution.prepareRun(taskId, {
            key: intent.payload.key,
            runId: previous.runId,
          });
          if (!intent) continue;
        }
        const current = previous?.retired ? previous : yield* start(intent);
        const { runId } = current;
        if (current.retired)
          return yield* execution.fail(
            taskId,
            "The exact pinned executor is no longer registered. Restore that version before resuming.",
          );
        const wait = workflows.waitFor(
          runId,
          (run) => run.status === "waiting" || run.status === "paused" || run.endedAt !== null,
        );
        let settled = (yield* workflows.get(runId)).run;
        if (!settled.retired) settled = yield* wait;
        if (settled.status === "paused" && !settled.retired) {
          yield* workflows.resume(runId);
          settled = yield* wait;
        }
        let continues = 0;
        while (settled.status === "waiting" && continues < 8) {
          const question = (yield* workflows.questions).find(
            (entry) => entry.runId === runId && entry.name.startsWith("goal-control/"),
          );
          if (!question || !Schema.is(controlRequest)(question.request)) break;
          const changed = yield* execution.changed(taskId, question.request.data.reviewVersion);
          if (!changed) break;
          const state = yield* execution.state(taskId).pipe(Effect.option);
          const queuedCommand =
            state._tag === "Some" &&
            state.value.messages.some((message) => !message.handled && message.adjustment);
          if (continues > 0 && !queuedCommand) break;
          {
            yield* workflows.answer(
              runId,
              question.name,
              { choice: "continue" },
              { label: intent.payload.ownerId },
            );
            settled = yield* workflows.waitFor(
              runId,
              (run) =>
                (run.status === "waiting" && run.detail !== question.name) ||
                run.status === "paused" ||
                run.endedAt !== null,
            );
            continues += 1;
          }
        }
        if (settled.status === "cancelled")
          return yield* execution.cancel(taskId, intent.payload.key, runId);
        if (settled.retired)
          return yield* execution.fail(
            taskId,
            "The exact pinned executor is no longer registered. Restore that version before resuming.",
          );
        if (settled.endedAt !== null) {
          const next = yield* execution.prepareRun(taskId);
          if (next?.followup && next.payload.key !== intent.payload.key) dirty.add(taskId);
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
    cancelWaiting: Effect.fn("WorkbenchGoals.cancelWaiting")(function* (projectId, taskId) {
      const task = yield* execution.state(taskId);
      const runId = task.execution?.runId;
      if (task.projectId !== projectId || !runId || active.has(taskId)) return false;
      if (!["waiting_input", "cancelled", "draft", "awaiting_start"].includes(task.status))
        return false;
      const key = Object.keys(task.runIntents ?? {}).find((key) => task.runIds?.[key] === runId);
      if (!key) return false;
      const { run } = yield* workflows.get(runId).pipe(
        Effect.mapError(
          (cause) =>
            new GoalError({
              status: 503,
              code: "unavailable",
              message: "无法读取任务的执行状态。",
              cause,
            }),
        ),
      );
      if (run.status !== "waiting" && run.status !== "cancelled") return false;
      yield* execution.cancel(taskId, key, runId, true);
      if (run.status === "waiting")
        yield* workflows.cancel(runId, "The user deleted the waiting Workbench task.").pipe(
          Effect.mapError(
            (cause) =>
              new GoalError({
                status: 503,
                code: "unavailable",
                message: "无法结束等待中的任务。请重试删除。",
                cause,
              }),
          ),
        );
      return true;
    }),
    readEvidence: execution.readEvidence,
    createDraft: execution.createDraft,
    updateDraft: execution.updateDraft,
    preview: Effect.fn("WorkbenchGoals.preview")(function* (projectId, taskId) {
      if (yield* execution.preview(projectId, taskId)) yield* wake(taskId);
    }),
    start: Effect.fn("WorkbenchGoals.start")(function* (...args) {
      const receipt = yield* execution.start(...args);
      yield* wake(receipt.taskId);
      return receipt;
    }),
    pinnedPlan: execution.pinnedPlan,
    submit: Effect.fn("WorkbenchGoals.submit")(function* (projectId, actor, input, access) {
      const task = yield* execution.submit(projectId, actor, input, access);
      const state = yield* execution.state(task.taskId);
      if (
        state.status !== "completed" &&
        state.status !== "waiting_input" &&
        state.status !== "cancelled"
      )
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
    adjust: Effect.fn("WorkbenchGoals.adjust")(function* (...args) {
      const receipt = yield* execution.adjust(...args);
      yield* wake(receipt.taskId);
      return receipt;
    }),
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
