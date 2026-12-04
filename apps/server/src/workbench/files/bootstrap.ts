import { SqliteWorkbenchStore } from "@t3tools/workbench-adapters";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as DispatchStore from "../WorkbenchDispatchStore.ts";
import { ExecutorOutcome } from "../WorkbenchSchema.ts";
import { layerKeyValues } from "../../workflows/stepServices.ts";
import * as WorkflowStore from "../../workflows/WorkflowStore.ts";
import * as Files from "./WorkbenchFiles.ts";
import * as Http from "./http.ts";
import * as GoalStore from "../workbenchGoalLayers.ts";
import { openGoalStore } from "@t3tools/workbench-adapters/sqlite-goals";

const decodeOutcome = Schema.decodeUnknownEffect(Schema.fromJsonString(ExecutorOutcome));

export const layerTasks = Layer.effect(
  Files.WorkbenchFileTasks,
  Effect.gen(function* () {
    const store = yield* DispatchStore.WorkbenchDispatchStore;
    const runs = yield* WorkflowStore.WorkflowStore;
    const database = yield* Effect.serviceOption(GoalStore.GoalDatabase);
    const goals = Option.isSome(database)
      ? yield* Effect.sync(() => openGoalStore(database.value.database))
      : undefined;
    const failed = () =>
      new Files.WorkbenchFilesError({ code: "not_found", message: "任务不存在或尝试已变更。" });
    return Files.WorkbenchFileTasks.of({
      get: Effect.fn("WorkbenchFileTasks.get")(function* (taskId) {
        const task = yield* store.get(taskId).pipe(
          Effect.catchTags({
            WorkbenchTaskNotFoundError: () =>
              Effect.try({
                try: () => {
                  if (!goals) throw failed();
                  return goals.get(taskId);
                },
                catch: failed,
              }).pipe(
                Effect.map((goal) => ({
                  projectId: goal.projectId,
                  taskId,
                  runId: goal.taskId,
                  dispatchKey: goal.taskId,
                  submittedBy: goal.actor,
                  status:
                    goal.status === "completed"
                      ? ("completed" as const)
                      : goal.status === "failed" || goal.status === "cancelled"
                        ? ("failed" as const)
                        : ("launched" as const),
                })),
              ),
          }),
        );
        return {
          projectId: task.projectId,
          taskId,
          attemptId: task.runId ?? task.dispatchKey,
          ownerId: task.submittedBy,
          ...("materialIds" in task ? { materialIds: task.materialIds } : {}),
          status: task.status,
        };
      }),
      recover: Effect.fn("WorkbenchFileTasks.recover")(function* (taskId) {
        const task = yield* store.get(taskId).pipe(Effect.mapError(failed));
        if (task.status !== "launched" || task.runId === undefined) return undefined;
        const run = yield* runs.run(task.runId);
        if (
          run?.status !== "completed" ||
          run.idempotency_key !== task.dispatchKey ||
          run.workflow !== task.executorName ||
          Number(run.version) !== task.executorVersion
        )
          return undefined;
        const outcome = yield* decodeOutcome(run.result_json).pipe(
          Effect.mapError(
            () =>
              new Files.WorkbenchFilesError({ code: "conflict", message: "执行结果无法恢复。" }),
          ),
        );
        return {
          projectId: task.projectId,
          taskId,
          attemptId: task.runId,
          summary: outcome.summary,
          text: outcome.text,
          files: (outcome.files ?? []).map(({ materialId, name }) => ({
            materialId,
            ...(name === undefined ? {} : { name }),
          })),
        };
      }),
      complete: Effect.fn("WorkbenchFileTasks.complete")(function* (receipt) {
        const task = yield* store.get(receipt.taskId).pipe(Effect.mapError(failed));
        if (
          task.projectId !== receipt.projectId ||
          task.runId !== receipt.attemptId ||
          receipt.state !== "saved" ||
          (task.status !== "launched" && task.status !== "completed")
        )
          return yield* failed();
        yield* store
          .settle(task.taskId, {
            kind: "completed",
            result: new ExecutorOutcome({ summary: receipt.summary, text: receipt.text ?? "" }),
          })
          .pipe(Effect.mapError(failed));
      }),
    });
  }),
);

export const layerService = Files.layer.pipe(
  Layer.provide(layerTasks),
  Layer.provide(WorkflowStore.layer),
  Layer.provide(GoalStore.layerDatabase),
  Layer.provide(DispatchStore.layer),
  Layer.provide(layerKeyValues),
  Layer.provide(SqliteWorkbenchStore.layer),
);

export const layer = Http.layer.pipe(Layer.provide(layerService));
