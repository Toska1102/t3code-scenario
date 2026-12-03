import * as NodeSqlite from "node:sqlite";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { createProjectChat } from "../../../../packages/workbench-core/src/projects/application/ProjectChat.ts";
import { openProjectChatStore } from "../../../../packages/workbench-adapters/src/sqlite/projectChatStore.ts";
import { createWorkbenchReviewSqliteStore } from "../../../../packages/workbench-adapters/src/sqlite/workbenchReviewSqliteStore.ts";
import {
  createWorkbenchReviewService,
  WorkbenchReviewError,
  type DecideReviewActor,
  type DecideReviewInput,
  type WorkbenchReviewService,
} from "../../../../packages/workbench-core/src/tasks/workbenchReviewService.ts";
import type {
  WorkbenchReviewRecord,
  WorkbenchTaskReviewState,
} from "../../../../packages/workbench-core/src/tasks/workbenchReviewMemoryStore.ts";
import { ServerConfig } from "../config.ts";
import * as Workflows from "../workflows/Workflows.ts";
import * as LocalWorkbenchUser from "./LocalWorkbenchUser.ts";
import * as ManualDispatch from "./ManualDispatch.ts";
import { WorkbenchDispatchStore } from "./WorkbenchDispatchStore.ts";
import * as WorkbenchGoals from "./WorkbenchGoals.ts";
import type { ExecutionSnapshot, WorkbenchTask } from "./WorkbenchSchema.ts";
import { isSqliteBusy, sqliteEffect } from "./workbenchSqlite.ts";

class ReviewOperationFailed extends Schema.TaggedError<
  ReviewOperationFailed,
  { readonly brand: unique symbol }
>()("ReviewOperationFailed", { cause: Schema.Defect() }) {
  override get message() {
    return "Workbench review operation failed.";
  }
}

interface ManualReviewRuntime {
  readonly projectId: string;
  readonly run?: Pick<
    Effect.Success<ReturnType<Workflows.Workflows["Service"]["get"]>>["run"],
    "status" | "retired"
  >;
}

const canResume = (manual: ManualReviewRuntime | undefined) =>
  manual === undefined ||
  (manual.run !== undefined &&
    !manual.run.retired &&
    (manual.run.status === "running" || manual.run.status === "waiting"));

function reviewEffect<A>(action: () => A) {
  return Effect.try({
    try: action,
    catch: (cause) =>
      cause instanceof WorkbenchReviewError ? cause : new ReviewOperationFailed({ cause }),
  });
}

const isReviewOperationFailed = Schema.is(ReviewOperationFailed);

/**
 * The in-transaction pause guard: reading the goal snapshot on the same
 * connection as the review write makes pause acceptance and the signature
 * follow one server order. A decision that already landed replays above this.
 */
const taskReplanAuthorizer = (database: NodeSqlite.DatabaseSync) => (taskId: string) => {
  let row: { snapshot: string } | undefined;
  try {
    row = database.prepare("SELECT snapshot FROM workbench_goals WHERE task_id = ?").get(taskId) as
      | { snapshot: string }
      | undefined;
  } catch (cause) {
    if (cause instanceof Error && cause.message === "no such table: workbench_goals") return;
    throw cause;
  }
  if (!row) return;
  const snapshot = JSON.parse(row.snapshot) as { taskReplan?: unknown };
  if (snapshot.taskReplan !== undefined)
    throw new WorkbenchReviewError("review_paused", "重规划已暂停旧轮，评审签批已停止。");
};

const retryBusy = <A>(action: Effect.Effect<A, WorkbenchReviewError | ReviewOperationFailed>) =>
  action.pipe(
    Effect.retry({
      while: (error) => isReviewOperationFailed(error) && isSqliteBusy(error.cause),
      schedule: Schedule.spaced("25 millis"),
      times: 200,
    }),
  );

interface ReviewRuntime {
  readonly manualRuntime?: (taskId: string) => Effect.Effect<ManualReviewRuntime | undefined>;
  readonly wakeAfterDecision?: Effect.Effect<void>;
  readonly taskReplanOpen?: (taskId: string) => Effect.Effect<boolean>;
  readonly stopAfterReturn?: (
    taskId: string,
    superseded: ReadonlyArray<{ readonly stepId: string; readonly attempt: number }>,
  ) => Effect.Effect<void>;
}

export function makeReviewOperations(
  service: WorkbenchReviewService,
  runtime: ReviewRuntime = {},
  transaction?: <A>(projectId: string, action: (reviews: WorkbenchReviewService) => A) => A,
) {
  const manualRuntime = runtime.manualRuntime ?? (() => Effect.undefined);
  return {
    listOpenReviews: Effect.fn("WorkbenchRuntimeReviews.listOpenReviews")(function* (
      reviewerId: string,
    ) {
      const entries = yield* reviewEffect(() => service.listOpenReviews({ reviewerId }));
      const open = runtime.taskReplanOpen;
      if (!open || entries.length === 0) return entries;
      // A paused old round withdraws its review todos from the reviewer queue.
      const paused = yield* Effect.forEach(entries, (entry) => open(entry.taskId), {
        concurrency: "unbounded",
      });
      return entries.filter((_, index) => !paused[index]);
    }, retryBusy),
    getTaskSnapshot: Effect.fn("WorkbenchRuntimeReviews.getTaskSnapshot")(function* (
      taskId: string,
      reviewerId: string,
      canOperate: boolean,
    ) {
      const paused = yield* (runtime.taskReplanOpen ?? (() => Effect.succeed(false)))(taskId);
      const actionable = canOperate && !paused && canResume(yield* manualRuntime(taskId));
      return yield* reviewEffect(() => service.getTaskSnapshot(taskId, reviewerId, actionable));
    }, retryBusy),
    decideReview: Effect.fn("WorkbenchRuntimeReviews.decideReview")(function* (
      input: DecideReviewInput,
      actor: DecideReviewActor,
    ) {
      const paused = yield* (runtime.taskReplanOpen ?? (() => Effect.succeed(false)))(input.taskId);
      if (paused)
        return yield* reviewEffect(() => {
          const receipt = service.replayDecision(input, actor);
          if (receipt) return receipt;
          throw new WorkbenchReviewError("review_paused", "重规划已暂停旧轮，评审签批已停止。");
        });
      const manual = yield* manualRuntime(input.taskId);
      const before =
        input.decision === "return" && runtime.stopAfterReturn
          ? yield* reviewEffect(() => service.getTask(input.taskId))
          : undefined;
      const record = yield* reviewEffect(() => {
        if (canResume(manual)) {
          return transaction && manual
            ? transaction(manual.projectId, (reviews) => reviews.decideReview(input, actor))
            : service.decideReview(input, actor);
        }
        const receipt = service.replayDecision(input, actor);
        if (receipt) return receipt;
        throw new WorkbenchReviewError("review_read_only", "This task can no longer resume.");
      });
      if (record.status === "returned" && before && runtime.stopAfterReturn) {
        const after = yield* reviewEffect(() => service.getTask(input.taskId));
        const superseded = supersededAttempts(before, after);
        if (superseded.length > 0)
          yield* runtime.stopAfterReturn(record.taskId, superseded).pipe(Effect.ignore);
      }
      yield* runtime.wakeAfterDecision ?? Effect.void;
      return record;
    }, retryBusy),
  };
}

/** Attempts a decision advanced, with the attempt each was running before it. */
function supersededAttempts(
  before: WorkbenchTaskReviewState | undefined,
  after: WorkbenchTaskReviewState | undefined,
): Array<{ stepId: string; attempt: number }> {
  if (!before || !after) return [];
  const superseded: Array<{ stepId: string; attempt: number }> = [];
  for (const [stepId, run] of Object.entries(after.stepRuns)) {
    const previous = before.stepRuns[stepId]?.attempt;
    if (previous !== undefined && run.attempt > previous)
      superseded.push({ stepId, attempt: previous });
  }
  return superseded;
}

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
    readonly transaction: <A>(
      projectId: string,
      action: (reviews: WorkbenchReviewService) => A,
    ) => A;
  },
) => ({
  service,
  read: Effect.fn("WorkbenchRuntimeReviews.read")((taskId: string) =>
    sqliteEffect(() => service.getTask(taskId)),
  ),
  operations: (runtime: ReviewRuntime) => makeReviewOperations(service, runtime, chat?.transaction),
  ensure: Effect.fn("WorkbenchRuntimeReviews.ensure")(function* (
    taskId: string,
    snapshot: ExecutionSnapshot,
  ) {
    const reviews = reviewsOf(snapshot);
    if (reviews.length === 0 || service.getTask(taskId)) return;
    if (reviews.some((review) => !review.reviewerId))
      return yield* Effect.die(new Error("The manual review has no assigned reviewer."));
    yield* sqliteEffect(() => {
      const create = (reviewService: WorkbenchReviewService) =>
        reviewService.createTask({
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
        });
      return chat ? chat.transaction(snapshot.projectId, create) : create(service);
    });
  }),
  complete: Effect.fn("WorkbenchRuntimeReviews.complete")(function* (
    taskId: string,
    stepId: string,
    attempt: number,
  ) {
    const task = chat ? yield* chat.task(taskId).pipe(Effect.option) : Option.none();
    const complete = (reviews: WorkbenchReviewService) => {
      const state = reviews.getTask(taskId);
      if (!state || (state.stepRuns[stepId]?.attempt ?? 0) > attempt) return;
      reviews.completeStep({ taskId, stepId, attempt });
    };
    yield* sqliteEffect(() =>
      chat && Option.isSome(task)
        ? chat.transaction(task.value.projectId, complete)
        : complete(service),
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

export const reviewOperations = Effect.gen(function* () {
  const { dbPath } = yield* ServerConfig;
  const goals = yield* WorkbenchGoals.WorkbenchGoals;
  const localReviewerId = yield* LocalWorkbenchUser.LocalWorkbenchUser;
  const runtimeReviews = yield* Effect.serviceOption(WorkbenchRuntimeReviews);
  const workflows = yield* Effect.serviceOption(Workflows.Workflows);
  const manualDispatch = yield* Effect.serviceOption(ManualDispatch.ManualDispatch);
  const tasks = yield* WorkbenchDispatchStore;
  const manualRuntime = Effect.fn("WorkbenchRuntimeReviews.manualRuntime")(function* (
    taskId: string,
  ) {
    const task = yield* Effect.option(tasks.get(taskId));
    if (Option.isNone(task)) return undefined;
    const manual = { projectId: task.value.projectId };
    if (Option.isNone(manualDispatch) || Option.isNone(workflows) || !task.value.runId)
      return manual;
    const snapshot = yield* Effect.option(workflows.value.get(task.value.runId));
    return Option.isSome(snapshot) ? { ...manual, run: snapshot.value.run } : manual;
  });
  const notify =
    Option.isSome(runtimeReviews) && Option.isSome(workflows)
      ? runtimeReviews.value.wakePending(workflows.value)
      : Effect.void;
  const runtime = {
    manualRuntime,
    taskReplanOpen: (taskId: string) =>
      goals.taskReplan(taskId).pipe(
        Effect.map((replan) => replan !== undefined),
        Effect.orElseSucceed(() => false),
      ),
    stopAfterReturn: (
      taskId: string,
      superseded: ReadonlyArray<{ readonly stepId: string; readonly attempt: number }>,
    ) => goals.stopAfterReturn(taskId, superseded).pipe(Effect.ignore),
    wakeAfterDecision: Effect.all([goals.wakePending, notify], { discard: true }),
  };
  if (Option.isSome(runtimeReviews)) return runtimeReviews.value.operations(runtime);

  const database = yield* Effect.acquireRelease(
    Effect.sync(() => new NodeSqlite.DatabaseSync(dbPath)),
    (connection) => Effect.sync(() => connection.close()),
  );
  const service = createWorkbenchReviewService({
    store: createWorkbenchReviewSqliteStore(database, { busyTimeoutMs: 0 }),
    localReviewerId,
    authorizeDecision: taskReplanAuthorizer(database),
  });
  return makeReviewOperations(service, runtime);
});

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
    return make(
      createWorkbenchReviewService({
        store,
        localReviewerId,
        authorizeDecision: taskReplanAuthorizer(database),
      }),
      tasks.unsettled,
      {
        task: tasks.get,
        transaction(projectId, action) {
          const reviews = createWorkbenchReviewService({
            store,
            localReviewerId,
            authorizeDecision: taskReplanAuthorizer(database),
            onEvent(event) {
              if (event.type !== "review.opened") return;
              const record = event.payload;
              const gate = store
                .getTask(record.taskId)
                ?.task.steps.find((step) => step.stepId === record.stepId);
              if (gate) chat.recordManualReview(projectId, record, gate.executor);
            },
          });
          database.exec("BEGIN IMMEDIATE");
          try {
            const result = action(reviews);
            database.exec("COMMIT");
            return result;
          } catch (error) {
            database.exec("ROLLBACK");
            throw error;
          }
        },
      },
    );
  }),
);
