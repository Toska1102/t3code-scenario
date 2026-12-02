import * as NodeSqlite from "node:sqlite";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { createWorkbenchReviewSqliteStore } from "../../../../packages/workbench-adapters/src/sqlite/workbenchReviewSqliteStore.ts";
import { createWorkbenchReviewService } from "../../../../packages/workbench-core/src/tasks/workbenchReviewService.ts";
import { ServerConfig } from "../config.ts";
import { createWorkbenchReviewHttpLayer } from "./workbenchReviewHttp.ts";
import { WorkbenchGoals } from "./WorkbenchGoals.ts";
import { WorkbenchRuntimeReviews } from "./WorkbenchRuntimeReviews.ts";
import { Workflows } from "../workflows/Workflows.ts";
import { layerKeyValues } from "../workflows/stepServices.ts";
import * as DispatchStore from "./WorkbenchDispatchStore.ts";
import { ManualDispatch } from "./ManualDispatch.ts";

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const { dbPath } = yield* ServerConfig;
    const goals = yield* WorkbenchGoals;
    const runtimeReviews = yield* Effect.serviceOption(WorkbenchRuntimeReviews);
    const workflows = yield* Effect.serviceOption(Workflows);
    const manualDispatch = yield* Effect.serviceOption(ManualDispatch);
    const tasks = yield* DispatchStore.WorkbenchDispatchStore;
    const canResumeTask = Effect.fn("WorkbenchReview.canResumeTask")(function* (taskId: string) {
      const task = yield* Effect.option(tasks.get(taskId));
      if (Option.isNone(task)) return true;
      if (Option.isNone(manualDispatch) || Option.isNone(workflows) || !task.value.runId)
        return false;
      const run = yield* Effect.option(workflows.value.get(task.value.runId));
      return (
        Option.isSome(run) &&
        (run.value.run.status === "running" || run.value.run.status === "waiting")
      );
    });
    const database = yield* Effect.acquireRelease(
      Effect.sync(() => new NodeSqlite.DatabaseSync(dbPath)),
      (connection) => Effect.sync(() => connection.close()),
    );
    const service = Option.isSome(runtimeReviews)
      ? runtimeReviews.value.service
      : createWorkbenchReviewService({
          store: createWorkbenchReviewSqliteStore(database, { busyTimeoutMs: 0 }),
        });
    const notify =
      Option.isSome(runtimeReviews) && Option.isSome(workflows)
        ? runtimeReviews.value.wakePending(workflows.value)
        : Effect.void;
    return createWorkbenchReviewHttpLayer({
      service,
      canResumeTask,
      onDecision: Effect.all([goals.wakePending, notify], { discard: true }),
    });
  }),
).pipe(Layer.provide(DispatchStore.layer), Layer.provide(layerKeyValues));
