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

export const make = (
  service: WorkbenchReviewService,
  tasks: Effect.Effect<ReadonlyArray<WorkbenchTask>>,
) => ({
  service,
  ensure: Effect.fn("WorkbenchRuntimeReviews.ensure")(function* (
    taskId: string,
    snapshot: ExecutionSnapshot,
  ) {
    if (!snapshot.review || service.getTask(taskId)) return;
    const review = snapshot.review;
    if (!review.reviewerId)
      return yield* Effect.die(new Error("The manual review has no assigned reviewer."));
    yield* Effect.sync(() =>
      service.createTask({
        taskId,
        steps: [
          ...snapshot.steps.map((step) => ({
            stepId: step.id,
            dependsOn: step.dependsOn ?? [],
            executor: step.name,
          })),
          {
            stepId: `review/${review.stepId}`,
            dependsOn: [review.stepId],
            executor: review.title,
            reviewerId: review.reviewerId!,
          },
        ],
      }),
    );
  }),
  complete: Effect.fn("WorkbenchRuntimeReviews.complete")(function* (
    taskId: string,
    stepId: string,
    attempt: number,
  ) {
    if (!service.getTask(taskId)) return;
    yield* Effect.sync(() => service.completeStep({ taskId, stepId, attempt }));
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
              review.stepId === `review/${stepId}` &&
              review.attempt === attempt &&
              (review.status === "approved" || review.status === "returned"),
          ),
      ),
    );
  }),
  wakePending: Effect.fn("WorkbenchRuntimeReviews.wakePending")(function* (
    workflows: Workflows.Workflows["Service"],
  ) {
    for (const task of yield* tasks) {
      if (!task.runId || !task.snapshot.review) continue;
      const stepId = task.snapshot.review.stepId;
      const records = service.getTask(task.taskId)?.reviews ?? [];
      for (const record of records) {
        if (
          record.stepId !== `review/${stepId}` ||
          (record.status !== "approved" && record.status !== "returned")
        )
          continue;
        const wait = `review/${stepId}${record.attempt === 1 ? "" : `/attempt/${record.attempt}`}`;
        yield* workflows
          .signal(
            { runId: task.runId, wait },
            {
              choice: record.status === "approved" ? "approve" : `return:${record.returnToStepId}`,
              ...(record.reason === undefined ? {} : { reason: record.reason }),
            },
            {
              id: `workbench-review:${task.taskId}:${record.attempt}`,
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
      createWorkbenchReviewService({ store: createWorkbenchReviewSqliteStore(database) }),
      tasks.unsettled,
    );
  }),
);
