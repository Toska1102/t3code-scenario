import * as NodeSqlite from "node:sqlite";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { createWorkbenchReviewSqliteStore } from "../../../../packages/workbench-adapters/src/sqlite/workbenchReviewSqliteStore.ts";
import { createWorkbenchReviewService } from "../../../../packages/workbench-core/src/tasks/workbenchReviewService.ts";
import { ServerConfig } from "../config.ts";
import { createWorkbenchReviewApp, type WorkbenchReviewRuntime } from "./workbenchReviewApp.ts";
import { createWorkbenchReviewHttpLayer } from "./workbenchReviewHttp.ts";
import { WorkbenchGoals } from "./WorkbenchGoals.ts";
import { WorkbenchRuntimeReviews } from "./WorkbenchRuntimeReviews.ts";
import { Workflows } from "../workflows/Workflows.ts";
import { layerKeyValues } from "../workflows/stepServices.ts";
import * as LocalWorkbenchUser from "./LocalWorkbenchUser.ts";
import * as DispatchStore from "./WorkbenchDispatchStore.ts";
import * as ManualDispatch from "./ManualDispatch.ts";

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const { dbPath } = yield* ServerConfig;
    const goals = yield* WorkbenchGoals;
    const localReviewerId = yield* LocalWorkbenchUser.LocalWorkbenchUser;
    const runtimeReviews = yield* Effect.serviceOption(WorkbenchRuntimeReviews);
    const workflows = yield* Effect.serviceOption(Workflows);
    const manualDispatch = yield* Effect.serviceOption(ManualDispatch.ManualDispatch);
    const tasks = yield* DispatchStore.WorkbenchDispatchStore;
    const runtime: WorkbenchReviewRuntime = Effect.fn("WorkbenchReview.runtime")(
      function* (taskId) {
        const task = yield* Effect.option(tasks.get(taskId));
        if (Option.isNone(task)) return { kind: "goal" } as const;
        const manual = { kind: "manual", projectId: task.value.projectId } as const;
        if (Option.isNone(manualDispatch) || Option.isNone(workflows) || !task.value.runId)
          return manual;
        const snapshot = yield* Effect.option(workflows.value.get(task.value.runId));
        return Option.isSome(snapshot) ? { ...manual, run: snapshot.value.run } : manual;
      },
    );
    const database = yield* Effect.acquireRelease(
      Effect.sync(() => new NodeSqlite.DatabaseSync(dbPath)),
      (connection) => Effect.sync(() => connection.close()),
    );
    const service = Option.isSome(runtimeReviews)
      ? runtimeReviews.value.service
      : createWorkbenchReviewService({
          store: createWorkbenchReviewSqliteStore(database, { busyTimeoutMs: 0 }),
          localReviewerId,
        });
    const notify =
      Option.isSome(runtimeReviews) && Option.isSome(workflows)
        ? runtimeReviews.value.wakePending(workflows.value)
        : Effect.void;
    return createWorkbenchReviewHttpLayer({
      app: createWorkbenchReviewApp({
        service,
        runtime,
        ...(Option.isSome(runtimeReviews) && { decideReview: runtimeReviews.value.decideReview }),
        wakeAfterDecision: Effect.all([goals.wakePending, notify], { discard: true }),
      }),
    });
  }),
).pipe(Layer.provide(DispatchStore.layer), Layer.provide(layerKeyValues));
