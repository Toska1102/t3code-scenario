import * as NodeSqlite from "node:sqlite";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { createProjectChat } from "../../../../packages/workbench-core/src/projects/application/ProjectChat.ts";
import { openProjectChatStore } from "../../../../packages/workbench-adapters/src/sqlite/projectChatStore.ts";
import { createWorkbenchReviewSqliteStore } from "../../../../packages/workbench-adapters/src/sqlite/workbenchReviewSqliteStore.ts";
import {
  createWorkbenchReviewService,
  type WorkbenchReviewService,
} from "../../../../packages/workbench-core/src/tasks/workbenchReviewService.ts";
import type {
  WorkbenchReviewRecord,
  WorkbenchTaskReviewState,
} from "../../../../packages/workbench-core/src/tasks/workbenchReviewMemoryStore.ts";
import { ServerConfig } from "../config.ts";
import type * as Workflows from "../workflows/Workflows.ts";
import { WorkbenchDispatchStore } from "./WorkbenchDispatchStore.ts";
import type { ExecutionSnapshot, WorkbenchTask } from "./WorkbenchSchema.ts";
import { sqliteEffect } from "./workbenchSqlite.ts";
import * as LocalWorkbenchUser from "./LocalWorkbenchUser.ts";

const reviewsOf = (snapshot: ExecutionSnapshot) =>
  snapshot.reviews ?? (snapshot.review ? [snapshot.review] : []);
const reviewIdOf = (review: NonNullable<ExecutionSnapshot["review"]>) =>
  review.id ?? `review/${review.stepId}`;

const reviewRequest = Schema.decodeUnknownOption(
  Schema.Struct({
    data: Schema.Struct({
      taskId: Schema.String,
      reviewId: Schema.String,
      reviewerId: Schema.String,
      attempt: Schema.Number,
    }),
  }),
);

const currentDecision = (state: WorkbenchTaskReviewState, record: WorkbenchReviewRecord) => {
  if (
    record.status === "approved" &&
    (state.stepRuns[record.stepId]?.attempt !== record.attempt ||
      Object.entries(record.outputAttempts ?? {}).some(
        ([stepId, attempt]) => state.stepRuns[stepId]?.attempt !== attempt,
      ))
  ) {
    return { ...record, status: "invalidated" as const };
  }
  return record;
};

const reviewValue = (record: WorkbenchReviewRecord) => ({
  choice:
    record.status === "approved"
      ? "approve"
      : record.status === "invalidated"
        ? "rework"
        : `return:${record.returnToStepId}`,
  ...(record.reason === undefined ? {} : { reason: record.reason }),
});

export const make = (
  service: WorkbenchReviewService,
  tasks: Effect.Effect<ReadonlyArray<WorkbenchTask>>,
  chat?: {
    readonly task: WorkbenchDispatchStore["Service"]["get"];
    readonly transaction: <A>(projectId: string, action: () => A, taskId: string) => A;
  },
) => ({
  service,
  read: Effect.fn("WorkbenchRuntimeReviews.read")(function* (taskId: string, projectId: string) {
    const read = () => service.getTask(taskId);
    return yield* sqliteEffect(() => (chat ? chat.transaction(projectId, read, taskId) : read()));
  }),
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
    const task = chat ? yield* chat.task(taskId).pipe(Effect.option) : Option.none();
    const complete = () => {
      const state = service.getTask(taskId);
      if (!state || (state.stepRuns[stepId]?.attempt ?? 0) > attempt) return;
      service.completeStep({ taskId, stepId, attempt });
    };
    yield* sqliteEffect(() =>
      chat && Option.isSome(task)
        ? chat.transaction(task.value.projectId, complete, taskId)
        : complete(),
    );
  }),
  decision: Effect.fn("WorkbenchRuntimeReviews.decision")(function* (
    taskId: string,
    stepId: string,
    attempt: number,
  ) {
    const state = yield* sqliteEffect(() => service.getTask(taskId));
    if (!state) return Option.none();
    const record =
      state.reviews.find((review) => review.stepId === stepId && review.attempt === attempt) ??
      state.reviews.find(
        (review) => review.stepId === `review/${stepId}` && review.attempt === attempt,
      );
    // Replay needs the historical approval to reach a downstream return that superseded it.
    return record && record.status !== "open" ? Option.some(record) : Option.none();
  }),
  reviewAnswer: Effect.fn("WorkbenchRuntimeReviews.reviewAnswer")(function* (request: Schema.Json) {
    const decoded = reviewRequest(request);
    if (Option.isNone(decoded)) return;
    const { taskId, reviewId, reviewerId, attempt } = decoded.value.data;
    const state = yield* sqliteEffect(() => service.getTask(taskId));
    const record = state?.reviews.find(
      (review) =>
        review.stepId === reviewId &&
        review.attempt === attempt &&
        review.assignedReviewerId === reviewerId,
    );
    if (!state || !record || record.status === "open") return;
    const decision = currentDecision(state, record);
    return {
      value: reviewValue(decision),
      answeredBy: decision.status === "invalidated" ? undefined : decision.decidedByActorId,
      answeredAt: decision.status === "invalidated" ? undefined : decision.decidedAt,
    };
  }),
  approvalsCurrent: Effect.fn("WorkbenchRuntimeReviews.approvalsCurrent")(function* (
    taskId: string,
    attempts: ReadonlyArray<{ readonly stepId: string; readonly attempt: number }>,
  ) {
    const state = yield* sqliteEffect(() => service.getTask(taskId));
    return (
      state !== undefined &&
      attempts.every(({ stepId, attempt }) => {
        const record = state.reviews.find(
          (review) => review.stepId === stepId && review.attempt === attempt,
        );
        return record !== undefined && currentDecision(state, record).status === "approved";
      })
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
          .signal({ runId: task.runId, wait }, reviewValue(record), {
            id: `workbench-review:${task.taskId}:${record.stepId}:${record.attempt}`,
            ...(record.decidedByActorId === undefined
              ? {}
              : { answeredBy: record.decidedByActorId }),
          })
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
    const localReviewerId = yield* LocalWorkbenchUser.LocalWorkbenchUser;
    const database = yield* Effect.acquireRelease(
      Effect.sync(() => new NodeSqlite.DatabaseSync(dbPath)),
      (connection) => Effect.sync(() => connection.close()),
    );
    const store = createWorkbenchReviewSqliteStore(database, {
      busyTimeoutMs: 0,
      joinTransaction: true,
    });
    const chat = createProjectChat(openProjectChatStore(database));
    return make(createWorkbenchReviewService({ store, localReviewerId }), tasks.unsettled, {
      task: tasks.get,
      transaction(projectId, action, taskId) {
        database.exec("BEGIN IMMEDIATE");
        try {
          const result = action();
          const state = store.getTask(taskId);
          for (const record of state?.reviews ?? []) {
            const gate = state?.task.steps.find((step) => step.stepId === record.stepId);
            if (gate) chat.recordManualReview(projectId, record, gate.executor);
          }
          database.exec("COMMIT");
          return result;
        } catch (error) {
          database.exec("ROLLBACK");
          throw error;
        }
      },
    });
  }),
);
