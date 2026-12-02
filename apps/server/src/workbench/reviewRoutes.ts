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
import * as LocalWorkbenchUser from "./LocalWorkbenchUser.ts";

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const { dbPath } = yield* ServerConfig;
    const goals = yield* WorkbenchGoals;
    const localReviewerId = yield* LocalWorkbenchUser.LocalWorkbenchUser;
    const runtimeReviews = yield* Effect.serviceOption(WorkbenchRuntimeReviews);
    const workflows = yield* Effect.serviceOption(Workflows);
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
      service,
      onDecision: Effect.all([goals.wakePending, notify], { discard: true }),
    });
  }),
);
