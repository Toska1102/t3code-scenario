import * as NodeSqlite from "node:sqlite";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { createWorkbenchReviewSqliteStore } from "../../../../packages/workbench-adapters/src/sqlite/workbenchReviewSqliteStore.ts";
import {
  createWorkbenchReviewService,
  type WorkbenchReviewService,
} from "../../../../packages/workbench-core/src/tasks/workbenchReviewService.ts";
import { ServerConfig } from "../config.ts";
import type * as Workflows from "../workflows/Workflows.ts";
import { WorkbenchDispatchStore } from "./WorkbenchDispatchStore.ts";
import type { ExecutionSnapshot, WorkbenchTask } from "./WorkbenchSchema.ts";
import { sqliteEffect } from "./workbenchSqlite.ts";

const reviewsOf = (snapshot: ExecutionSnapshot) =>
  snapshot.reviews ?? (snapshot.review ? [snapshot.review] : []);
const reviewIdOf = (review: NonNullable<ExecutionSnapshot["review"]>) =>
  review.id ?? `review/${review.stepId}`;

export const make = (
  service: WorkbenchReviewService,
  tasks: Effect.Effect<ReadonlyArray<WorkbenchTask>>,
) => ({
  service,
  ensure: Effect.fn("WorkbenchRuntimeReviews.ensure")(function* (
    taskId: string,
    snapshot: ExecutionSnapshot,
  ) {
    const reviews = reviewsOf(snapshot);
    if (reviews.length === 0 || service.getTask(taskId)) return;
    if (reviews.some((review) => !review.reviewerId))
      return yield* Effect.die(new Error("The manual review has no assigned reviewer."));
    yield* sqliteEffect(() =>
      service.createTask({
        taskId,
        steps: [
          ...snapshot.steps.map((step) => ({
            stepId: step.id,
            dependsOn: step.dependsOn ?? [],
            executor: step.name,
          })),
          ...reviews.map((review) => ({
            stepId: reviewIdOf(review),
            dependsOn: review.dependsOn ?? [review.stepId],
            executor: review.title,
            reviewerId: review.reviewerId!,
          })),
        ],
      }),
    );
  }),
  complete: Effect.fn("WorkbenchRuntimeReviews.complete")(function* (
    taskId: string,
    stepId: string,
    attempt: number,
  ) {
    yield* sqliteEffect(() => {
      const state = service.getTask(taskId);
      if (!state || (state.stepRuns[stepId]?.attempt ?? 0) > attempt) return;
      service.completeStep({ taskId, stepId, attempt });
    });
  }),
  decision: Effect.fn("WorkbenchRuntimeReviews.decision")(function* (
    taskId: string,
    stepId: string,
    attempt: number,
  ) {
    return yield* Effect.sync(() =>
      Option.fromUndefinedOr(
        service
          .getTask(taskId)
          ?.reviews.find(
            (review) =>
              (review.stepId === stepId || review.stepId === `review/${stepId}`) &&
              review.attempt === attempt &&
              (review.status === "approved" ||
                review.status === "returned" ||
                review.status === "invalidated"),
          ),
      ),
    );
  }),
  wakePending: Effect.fn("WorkbenchRuntimeReviews.wakePending")(function* (
    workflows: Workflows.Workflows["Service"],
  ) {
    for (const task of yield* tasks) {
      if (!task.runId) continue;
      const reviews = reviewsOf(task.snapshot);
      const records = service.getTask(task.taskId)?.reviews ?? [];
      for (const record of records) {
        const review = reviews.find((candidate) => reviewIdOf(candidate) === record.stepId);
        if (
          !review ||
          (record.status !== "approved" &&
            record.status !== "returned" &&
            record.status !== "invalidated")
        )
          continue;
        const wait = `review/${review.id ?? review.stepId}${record.attempt === 1 ? "" : `/attempt/${record.attempt}`}`;
        yield* workflows
          .signal(
            { runId: task.runId, wait },
            {
              choice:
                record.status === "approved"
                  ? "approve"
                  : record.status === "invalidated"
                    ? "rework"
                    : `return:${record.returnToStepId}`,
              ...(record.reason === undefined ? {} : { reason: record.reason }),
            },
            {
              id: `workbench-review:${task.taskId}:${record.stepId}:${record.attempt}`,
              ...(record.decidedByActorId === undefined
                ? {}
                : { answeredBy: record.decidedByActorId }),
            },
          )
          .pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Manual review notification remains pending", cause),
            ),
          );
      }
    }
  }),
});

export class WorkbenchRuntimeReviews extends Context.Service<
  WorkbenchRuntimeReviews,
  ReturnType<typeof make>
>()("t3/workbench/WorkbenchRuntimeReviews") {}

export const layer = Layer.effect(
  WorkbenchRuntimeReviews,
  Effect.gen(function* () {
    const { dbPath } = yield* ServerConfig;
    const tasks = yield* WorkbenchDispatchStore;
    const database = yield* Effect.acquireRelease(
      Effect.sync(() => new NodeSqlite.DatabaseSync(dbPath)),
      (connection) => Effect.sync(() => connection.close()),
    );
    return make(
      createWorkbenchReviewService({
        store: createWorkbenchReviewSqliteStore(database, { busyTimeoutMs: 0 }),
      }),
      tasks.unsettled,
    );
  }),
);
