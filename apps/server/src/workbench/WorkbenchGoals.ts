import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type {
  WorkbenchGoalDetail,
  WorkbenchGoalEvidenceRead,
  ReadWorkbenchGoalEvidence,
  WorkbenchPinnedGoalPlan,
  SubmitWorkbenchGoal,
  SendWorkbenchDirectGoalMessage,
  RequestWorkbenchTaskChange,
  CancelWorkbenchTaskChange,
  ConfirmWorkbenchTaskChange,
} from "@t3tools/contracts";
import { GoalError } from "./WorkbenchGoalStore.ts";
import { GoalExecution, GoalExecutionOutcome } from "./WorkbenchGoalExecution.ts";
import { Workflows } from "../workflows/Workflows.ts";
import { END_STEP } from "../workflows/workflow.ts";
import { taskReplanStopProven } from "../../../../packages/workbench-core/src/tasks/domain/TaskReplan.ts";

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
    readonly taskReplan: (
      taskId: string,
    ) => Effect.Effect<WorkbenchGoalDetail["taskReplan"], GoalError>;
    readonly pinnedPlan: (
      projectId: string,
      taskId: string,
      versionId?: string,
    ) => Effect.Effect<WorkbenchPinnedGoalPlan, GoalError>;
    readonly round: (
      projectId: string,
      taskId: string,
      roundId: string,
    ) => Effect.Effect<WorkbenchGoalDetail, GoalError>;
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
    readonly changeTask: (
      projectId: string,
      taskId: string,
      actor: string,
      input: RequestWorkbenchTaskChange,
      access?: { readonly allowMaterials: boolean },
    ) => Effect.Effect<
      { taskId: string; requestId: string; pause: "pausing" | "paused" },
      GoalError
    >;
    readonly confirmTaskChange: (
      projectId: string,
      taskId: string,
      actor: string,
      input: ConfirmWorkbenchTaskChange,
    ) => Effect.Effect<
      {
        taskId: string;
        requestId: string;
        planVersionId: string;
        launch: "stopping" | "starting" | "started" | "failed";
      },
      GoalError
    >;
    readonly cancelTaskChange: (
      projectId: string,
      taskId: string,
      actor: string,
      input: CancelWorkbenchTaskChange,
    ) => Effect.Effect<
      { taskId: string; requestId: string; restored: boolean; restoring: boolean },
      GoalError
    >;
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
    readonly stopAfterReturn: GoalExecution["Service"]["stopAfterReturn"];
  }
>()("t3/workbench/WorkbenchGoals") {}

const controlData = Schema.Struct({ messages: Schema.Number, reviewVersion: Schema.Number });
const controlRequest = Schema.Struct({ data: controlData });
const isGoalExecutionOutcome = Schema.is(GoalExecutionOutcome);

const make = Effect.gen(function* () {
  const execution = yield* GoalExecution;
  const workflows = yield* Workflows;
  const scope = yield* Scope.Scope;
  const active = new Map<string, Deferred.Deferred<void>>();
  const dirty = new Set<string>();
  const settleFailedCheckpoint = Effect.fn("WorkbenchGoals.settleFailedCheckpoint")(function* (
    details: Effect.Success<ReturnType<typeof workflows.get>>,
    ownerId: string,
  ) {
    const { run, steps } = details;
    const question = run.detail;
    if (run.status !== "waiting" || !question?.startsWith("goal-control/")) return run;
    const checkpoint = steps.find(
      ({ name }) => name === `advance/${question.slice("goal-control/".length)}`,
    );
    if (
      checkpoint?.status !== "completed" ||
      !isGoalExecutionOutcome(checkpoint.result) ||
      checkpoint.result.status !== "failed"
    )
      return run;
    // Replay reaches the saved failed outcome before executing any new work.
    yield* workflows.answer(run.runId, question, { choice: "continue" }, { label: ownerId });
    return yield* workflows.waitFor(
      run.runId,
      (current) =>
        current.endedAt !== null ||
        current.status === "paused" ||
        (current.status === "waiting" && current.detail !== question),
    );
  });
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
        const beforeDrive = yield* execution.state(taskId);
        if (beforeDrive.status === "cancelled") return;
        if (beforeDrive.taskReplan?.confirmation?.launch === "starting") {
          // A restart between round creation and handoff repairs the review graph
          // without starting a second stop driver.
          const repaired = yield* Effect.result(execution.beginReplannedRound(taskId));
          if (repaired._tag === "Failure") {
            yield* execution.markReplannedRoundFailed(taskId, repaired.failure.message);
            return;
          }
        }
        let intent = yield* execution.prepareRun(taskId);
        if (!intent) continue;
        const details =
          intent.runId === undefined
            ? undefined
            : yield* workflows
                .get(intent.runId)
                .pipe(Effect.catchTags({ WorkflowRunNotFoundError: () => Effect.undefined }));
        const previous =
          details && (yield* execution.state(taskId)).status === "failed"
            ? yield* settleFailedCheckpoint(details, intent.payload.ownerId)
            : details?.run;
        if (previous?.status === "cancelled") {
          const state = yield* execution.state(taskId);
          // A run cancelled for a replan pause (or a completed restore) is not a
          // task cancel: keep driving so the restored round's fresh run starts.
          if (
            state.taskReplan !== undefined ||
            state.recoveryRunKey !== undefined ||
            state.replanStoppedRuns?.[previous.runId] !== undefined
          ) {
            dirty.add(taskId);
            continue;
          }
          return yield* execution.cancel(taskId, intent.payload.key, previous.runId);
        }
        if (previous && previous.endedAt !== null) {
          const endedKey = intent.payload.key;
          intent = yield* execution.prepareRun(taskId, { key: endedKey, runId: previous.runId });
          if (!intent || intent.payload.key === endedKey) continue;
        }
        const started = previous?.retired
          ? { _tag: "Success" as const, success: previous }
          : yield* Effect.result(start(intent));
        if (started._tag === "Failure") {
          const replan = yield* execution.state(taskId).pipe(
            Effect.map((state) => state.taskReplan),
            Effect.orElseSucceed(() => undefined),
          );
          if (replan?.confirmation?.roundKey === intent.payload.key) {
            yield* execution.markReplannedRoundFailed(taskId, started.failure.message);
            return;
          }
          return yield* started.failure;
        }
        const current = started.success;
        const { runId } = current;
        if (current.retired)
          return yield* execution.fail(
            taskId,
            "The exact pinned executor is no longer registered. Restore that version before resuming.",
          );
        const roundConfirmation = (yield* execution.state(taskId)).taskReplan?.confirmation;
        if (roundConfirmation?.roundKey === intent.payload.key)
          yield* execution.markReplannedRoundStarted(taskId);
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
        while (settled.status === "waiting") {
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
        if (settled.status === "cancelled") {
          const state = yield* execution.state(taskId);
          if (
            state.taskReplan !== undefined ||
            state.recoveryRunKey !== undefined ||
            state.replanStoppedRuns?.[runId] !== undefined
          ) {
            dirty.add(taskId);
            continue;
          }
          return yield* execution.cancel(taskId, intent.payload.key, runId);
        }
        if (settled.retired)
          return yield* execution.fail(
            taskId,
            "The exact pinned executor is no longer registered. Restore that version before resuming.",
          );
        if (settled.endedAt !== null) {
          const failed = (yield* execution.state(taskId)).status === "failed";
          const next = yield* execution.prepareRun(
            taskId,
            failed ? { key: intent.payload.key, runId } : undefined,
          );
          if (next && (next.followup || failed) && next.payload.key !== intent.payload.key)
            dirty.add(taskId);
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
  const wakeAfterIdle = Effect.fn("WorkbenchGoals.wakeAfterIdle")(function* (taskId: string) {
    const idle = active.get(taskId);
    if (idle) yield* Deferred.await(idle);
    yield* wake(taskId);
  });
  const settleTaskReplanStop = Effect.fn("WorkbenchGoals.settleTaskReplanStop")(function* (
    taskId: string,
  ) {
    const current = yield* execution.state(taskId);
    if (!current.taskReplan) return { stopped: true, restored: false };
    const confirmation = current.taskReplan.confirmation;
    if (confirmation) {
      // A retry after round allocation already proved the retired old run; do not
      // read or cancel it again, and never treat it as the new run.
      if (confirmation.roundKey !== undefined) {
        yield* execution.beginReplannedRound(taskId);
        return { stopped: true, restored: false };
      }
      const oldRun = confirmation.oldRunId;
      // The first handoff needs a pinned old run; missing identity is not proof.
      if (oldRun === undefined) return { stopped: false, restored: false };
      yield* execution.recordReplanStop(taskId, oldRun);
      yield* workflows
        .cancel(oldRun, "A confirmed task replan ends the old round.")
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not stop the old goal run", { taskId, error }),
          ),
        );
      const after = yield* Effect.result(workflows.get(oldRun));
      if (after._tag === "Failure") {
        if (
          after.failure._tag === "WorkflowRunNotFoundError" &&
          current.taskReplan.pause === "paused" &&
          current.taskReplan.pausedRunId === oldRun
        ) {
          yield* execution.beginReplannedRound(taskId);
          return { stopped: true, restored: false };
        }
        yield* execution.markReplannedRoundFailed(
          taskId,
          "旧执行轮没有可核验的运行记录，无法开始新版。请重试启动新版。",
        );
        return { stopped: true, restored: false };
      }
      const stopped = taskReplanStopProven({
        run: after.success.run,
        steps: after.success.steps,
        endStep: END_STEP,
      });
      if (!stopped) return { stopped: false, restored: false };
      yield* execution.beginReplannedRound(taskId);
      return { stopped: true, restored: false };
    }
    const oldRun = current.execution?.runId;
    if (oldRun === undefined) {
      const restored = yield* execution.markTaskChangePaused(taskId);
      return { stopped: true, restored };
    }
    yield* execution.recordReplanStop(taskId, oldRun);
    yield* workflows
      .cancel(oldRun, "A task-level replan pauses the old round.")
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not stop the old goal run", { taskId, error }),
        ),
      );
    const after = yield* workflows.get(oldRun).pipe(Effect.option);
    const stopped = taskReplanStopProven({
      run: Option.isSome(after) ? after.value.run : undefined,
      steps: Option.isSome(after) ? after.value.steps : [],
      endStep: END_STEP,
    });
    const restored = stopped ? yield* execution.markTaskChangePaused(taskId) : false;
    return { stopped, restored };
  });
  const wakePending = execution.pending.pipe(
    Effect.flatMap((ids) => Effect.forEach(ids, wake, { discard: true })),
    Effect.catch((error) => Effect.logError("Could not recover pending goals", error)),
  );
  const pendingStops = new Map<string, Deferred.Deferred<void>>();
  const watchStop = Effect.fn("WorkbenchGoals.watchStop")(function* (taskId: string) {
    if (pendingStops.has(taskId)) return;
    const idle = Deferred.makeUnsafe<void>();
    pendingStops.set(taskId, idle);
    yield* Effect.gen(function* () {
      const task = yield* execution.state(taskId);
      const confirmation = task.taskReplan?.confirmation;
      const confirmedHandoff = confirmation?.launch === "stopping";
      if (task.taskReplan?.pause !== "pausing" && !confirmedHandoff) return;
      // Settle once before waiting for engine changes, so a missing/error run is
      // an observable retryable failure instead of an idle wait.
      const immediate = yield* settleTaskReplanStop(taskId);
      if (immediate.stopped) {
        const settled = yield* execution.state(taskId);
        if (immediate.restored || settled.taskReplan?.confirmation?.roundKey !== undefined)
          yield* wakeAfterIdle(taskId);
        return;
      }
      const runId = confirmation?.oldRunId ?? task.execution?.runId;
      const changes =
        runId === undefined || confirmation?.roundKey !== undefined
          ? Stream.make(null)
          : workflows.runChanges.pipe(
              Stream.filter((changed) => changed === null || changed === runId),
            );
      yield* changes.pipe(
        Stream.mapEffect(() => settleTaskReplanStop(taskId)),
        Stream.filter(({ stopped }) => stopped),
        Stream.take(1),
        Stream.runForEach(({ restored }) => {
          const confirmation = execution.state(taskId);
          return confirmation.pipe(
            Effect.flatMap((state) =>
              restored || state.taskReplan?.confirmation?.roundKey !== undefined
                ? wakeAfterIdle(taskId)
                : Effect.void,
            ),
            Effect.ignore,
          );
        }),
      );
    }).pipe(
      Effect.catch((error) => Effect.logError("Could not settle a paused goal", error)),
      Effect.ensuring(
        Effect.sync(() => {
          pendingStops.delete(taskId);
        }).pipe(Effect.andThen(Deferred.succeed(idle, undefined))),
      ),
      Effect.forkIn(scope),
    );
  });
  const recoverStops = execution.pendingTaskReplanStops.pipe(
    Effect.flatMap((ids) => Effect.forEach(ids, watchStop, { discard: true })),
    Effect.catch((error) => Effect.logError("Could not recover pending goal stops", error)),
  );
  yield* wakePending;
  yield* recoverStops;
  return WorkbenchGoals.of({
    get: execution.get,
    taskReplan: Effect.fn("WorkbenchGoals.taskReplan")((taskId: string) =>
      execution.state(taskId).pipe(Effect.map((state) => state.taskReplan)),
    ),
    cancelWaiting: Effect.fn("WorkbenchGoals.cancelWaiting")(function* (projectId, taskId) {
      const task = yield* execution.state(taskId);
      const runId = task.execution?.runId;
      if (task.projectId !== projectId || !runId || active.has(taskId)) return false;
      if (
        !["waiting_input", "cancelled", "draft", "awaiting_start", "failed"].includes(task.status)
      )
        return false;
      const key = Object.keys(task.runIntents ?? {}).find((key) => task.runIds?.[key] === runId);
      if (!key) return false;
      const details = yield* workflows.get(runId).pipe(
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
      const { run } = details;
      if (task.status === "failed") {
        if (task.retryDelivery || task.messages.some((message) => !message.handled)) return false;
        return (
          (yield* settleFailedCheckpoint(details, task.actor).pipe(
            Effect.mapError(
              (cause) =>
                new GoalError({
                  status: 503,
                  code: "unavailable",
                  message: "无法结束旧版本等待中的执行，请重试。",
                  cause,
                }),
            ),
          )).endedAt !== null
        );
      }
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
    round: execution.round,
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
    changeTask: Effect.fn("WorkbenchGoals.changeTask")(
      function* (projectId, taskId, actor, input, access) {
        const receipt = yield* execution.changeTask(
          projectId,
          taskId,
          actor,
          input,
          access ?? { allowMaterials: false },
        );
        yield* wake(taskId);
        yield* watchStop(taskId);
        return receipt;
      },
    ),
    confirmTaskChange: Effect.fn("WorkbenchGoals.confirmTaskChange")(
      function* (projectId, taskId, actor, input) {
        const receipt = yield* execution.confirmTaskChange(projectId, taskId, actor, input);
        yield* watchStop(taskId);
        yield* wake(taskId);
        return receipt;
      },
    ),
    cancelTaskChange: Effect.fn("WorkbenchGoals.cancelTaskChange")(
      function* (projectId, taskId, actor, input) {
        const receipt = yield* execution.cancelTaskChange(projectId, taskId, actor, input);
        if (receipt.restored) {
          // Let the old cancelled run's driver finish before starting the restored
          // round, so its wake is not lost to a loop that is already exiting.
          yield* wakeAfterIdle(taskId);
          return receipt;
        }
        if (receipt.restoring) yield* watchStop(taskId);
        return receipt;
      },
    ),
    retryDelivery: Effect.fn("WorkbenchGoals.retryDelivery")(function* (projectId, taskId) {
      yield* execution.retryDelivery(projectId, taskId);
      yield* wake(taskId);
    }),
    wakePending,
    stopAfterReturn: execution.stopAfterReturn,
    awaitIdle: Effect.fn("WorkbenchGoals.awaitIdle")(function* (taskId) {
      const stopping = pendingStops.get(taskId);
      if (stopping) yield* Deferred.await(stopping);
      const idle = active.get(taskId);
      if (idle) yield* Deferred.await(idle);
    }),
  });
});

export const layer = Layer.effect(WorkbenchGoals, make);
