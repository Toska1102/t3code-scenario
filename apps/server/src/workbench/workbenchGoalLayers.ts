import * as NodeSqlite from "node:sqlite";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import { openGoalStore } from "@t3tools/workbench-adapters/sqlite-goals";
import { GoalPersistence, storageFailure } from "@t3tools/workbench-core/goal-persistence";
import { createWorkbenchReviewSqliteStore } from "@t3tools/workbench-adapters/sqlite/workbenchReviewSqliteStore";
import { createGoalReviews } from "@t3tools/workbench-core/tasks/application/GoalReviews";
import { layerSchema } from "@t3tools/workbench-adapters/sqlite/schema";
import { ServerConfig } from "../config.ts";
import { isSqliteBusy } from "./workbenchSqlite.ts";
import * as LocalWorkbenchUser from "./LocalWorkbenchUser.ts";

export class GoalDatabase extends Context.Service<
  GoalDatabase,
  {
    readonly database: NodeSqlite.DatabaseSync;
    readonly roleMemoryEvents: PubSub.PubSub<string>;
  }
>()("t3/workbench/workbenchGoalLayers/GoalDatabase") {}

export const makeGoalDatabase = (database: NodeSqlite.DatabaseSync) =>
  Effect.map(PubSub.unbounded<string>(), (roleMemoryEvents) => ({ database, roleMemoryEvents }));

export const layerDatabase = Layer.effect(
  GoalDatabase,
  Effect.gen(function* () {
    const { dbPath } = yield* ServerConfig;
    const database = yield* Effect.acquireRelease(
      Effect.sync(() => new NodeSqlite.DatabaseSync(dbPath)),
      (db) => Effect.sync(() => db.close()),
    );
    return yield* makeGoalDatabase(database);
  }),
).pipe(Layer.provide(layerSchema));

export const layerPersistence = Layer.effect(
  GoalPersistence,
  Effect.gen(function* () {
    const { database, roleMemoryEvents } = yield* GoalDatabase;
    const localReviewerId = yield* LocalWorkbenchUser.LocalWorkbenchUser;
    return yield* Effect.try({
      try: () => {
        const store = openGoalStore(database);
        const reviewStore = createWorkbenchReviewSqliteStore(database, {
          busyTimeoutMs: 0,
          joinTransaction: true,
        });
        const review = createGoalReviews(reviewStore, localReviewerId);
        return { store, review, roleMemoryEvents, isRetryableFailure: isSqliteBusy };
      },
      catch: storageFailure,
    });
  }),
);
