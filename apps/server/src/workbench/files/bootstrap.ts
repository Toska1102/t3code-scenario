import { SqliteWorkbenchStore } from "@t3tools/workbench-adapters";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as DispatchStore from "../WorkbenchDispatchStore.ts";
import { ExecutorOutcome } from "../WorkbenchSchema.ts";
import { layerKeyValues } from "../../workflows/stepServices.ts";
import * as Files from "./WorkbenchFiles.ts";
import * as Http from "./http.ts";

export const layerTasks = Layer.effect(
  Files.WorkbenchFileTasks,
  Effect.gen(function* () {
    const store = yield* DispatchStore.WorkbenchDispatchStore;
    const failed = () =>
      new Files.WorkbenchFilesError({ code: "not_found", message: "任务不存在或尝试已变更。" });
    return Files.WorkbenchFileTasks.of({
      get: Effect.fn("WorkbenchFileTasks.get")(function* (taskId) {
        const task = yield* store.get(taskId).pipe(Effect.mapError(failed));
        return {
          projectId: task.projectId,
          taskId,
          attemptId: task.runId ?? task.dispatchKey,
          ownerId: task.submittedBy,
          status: task.status,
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
  Layer.provide(DispatchStore.layer),
  Layer.provide(layerKeyValues),
  Layer.provide(SqliteWorkbenchStore.layer),
);

export const layer = Http.layer.pipe(Layer.provide(layerService));
