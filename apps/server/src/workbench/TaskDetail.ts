import {
  TaskDetailTaskRecord,
  TaskDetailResult,
  type TaskDetailScope,
  type TaskDetailSnapshot,
  type TaskDetailHistoryCursor,
  type TaskDetailHistoryPage,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as Workflows from "../workflows/Workflows.ts";
import * as WorkflowStore from "../workflows/WorkflowStore.ts";
import * as TaskDetailThreads from "./TaskDetailThreads.ts";

export class TaskDetailError extends Schema.TaggedError<TaskDetailError>()("TaskDetailError", {
  status: Schema.Number,
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export class TaskDetail extends Context.Service<
  TaskDetail,
  {
    readonly snapshot: (
      projectId: string,
      taskId: string,
    ) => Effect.Effect<TaskDetailSnapshot, TaskDetailError>;
    readonly tasks: (
      projectId: string,
    ) => Effect.Effect<
      ReadonlyArray<{ taskId: string; title: string; status: TaskDetailSnapshot["status"] }>,
      TaskDetailError
    >;
    readonly version: (
      projectId: string,
      taskId: string,
    ) => Effect.Effect<TaskDetailTaskRecord["snapshot"], TaskDetailError>;
    readonly result: (
      projectId: string,
      taskId: string,
    ) => Effect.Effect<TaskDetailResult | null, TaskDetailError>;
    readonly history: (
      projectId: string,
      scope: TaskDetailScope,
      cursor?: TaskDetailHistoryCursor,
    ) => Effect.Effect<TaskDetailHistoryPage, TaskDetailError>;
    readonly send: (
      projectId: string,
      scope: TaskDetailScope,
    ) => Effect.Effect<never, TaskDetailError>;
    readonly watch: (projectId: string, taskId: string) => Stream.Stream<string, TaskDetailError>;
  }
>()("t3/workbench/TaskDetail") {}

const unavailable = (cause: unknown) =>
  new TaskDetailError({ status: 503, message: "Task detail is unavailable", cause });
const missing = () =>
  new TaskDetailError({ status: 404, message: "Task or scope not found in this project" });
const decodeTask = Schema.decodeUnknownEffect(TaskDetailTaskRecord);
const decodeResult = Schema.decodeUnknownEffect(TaskDetailResult);
const binding = (target: TaskDetailThreads.TaskThreadTarget) =>
  JSON.stringify([target.environmentId, target.threadId]);

const make = Effect.gen(function* () {
  const workflows = yield* Workflows.Workflows;
  const store = yield* WorkflowStore.WorkflowStore;
  const threads = yield* TaskDetailThreads.TaskDetailThreads;
  const stored = Effect.fn("TaskDetail.stored")(function* (key: string) {
    const rows = yield* workflows.stored(key).pipe(Effect.mapError(unavailable));
    return rows.find((row) => row.key === key)?.value;
  });
  const task = Effect.fn("TaskDetail.task")(function* (projectId: string, taskId: string) {
    const value = yield* stored(`workbench/task/${taskId}`);
    if (value === undefined) return yield* missing();
    const record = yield* decodeTask(value).pipe(
      Effect.mapError(() => unavailable({ message: "Invalid durable task record" })),
    );
    if (record.taskId !== taskId || record.projectId !== projectId) return yield* missing();
    if (
      record.snapshot.projectId !== projectId ||
      record.snapshot.teamId !== record.teamId ||
      record.snapshot.workflowVersionId !== record.workflowVersionId
    )
      return yield* unavailable({
        message: "Task snapshot identity does not match its pinned version",
      });
    return record;
  });
  const runtime = Effect.fn("TaskDetail.runtime")(function* (record: TaskDetailTaskRecord) {
    if (record.runId === undefined) return undefined;
    const owned = yield* store.runByKey(record.executorName, record.dispatchKey);
    if (owned?.run_id !== record.runId)
      return yield* unavailable({ message: "Run does not belong to this task dispatch" });
    const detail = yield* workflows.get(record.runId).pipe(Effect.mapError(unavailable));
    if (
      detail.run.workflow !== record.executorName ||
      detail.run.version !== record.executorVersion
    )
      return yield* unavailable({ message: "Run does not match the task's pinned executor" });
    return detail;
  });
  const result = Effect.fn("TaskDetail.result")(function* (projectId: string, taskId: string) {
    yield* task(projectId, taskId);
    const value = yield* stored(`workbench/result/${taskId}`);
    if (value === undefined) return null;
    const saved = yield* decodeResult(value).pipe(
      Effect.mapError(() => unavailable({ message: "Invalid formal result" })),
    );
    if (saved.taskId !== taskId)
      return yield* unavailable({ message: "Result belongs to another task" });
    return saved;
  });
  const snapshot = Effect.fn("TaskDetail.snapshot")(function* (
    projectId: string,
    taskId: string,
  ): Effect.fn.Return<TaskDetailSnapshot, TaskDetailError> {
    const record = yield* task(projectId, taskId);
    const detail = yield* runtime(record);
    const steps = record.snapshot.steps.map((step) => {
      const actual = detail?.steps.find(
        (candidate) => candidate.name === `step/${step.id}` && candidate.kind === "agent",
      );
      const failedUpstream = (step.dependsOn ?? []).some((id) =>
        detail?.steps.some(
          (candidate) => candidate.name === `step/${id}` && candidate.status === "failed",
        ),
      );
      return {
        id: step.id,
        title: step.name,
        agentName: step.agentInstanceId,
        status:
          actual?.status === "completed"
            ? ("done" as const)
            : actual?.status === "failed"
              ? ("failed" as const)
              : actual
                ? ("running" as const)
                : failedUpstream
                  ? ("blocked" as const)
                  : ("pending" as const),
      };
    });
    const saved = yield* result(projectId, taskId);
    const review = detail?.steps.some(
      (step) =>
        step.kind === "ask" &&
        step.status === "running" &&
        step.name === `review/${record.snapshot.review?.stepId}` &&
        record.snapshot.steps.some((candidate) => candidate.id === record.snapshot.review?.stepId),
    );
    const failed =
      record.status === "failed" ||
      detail?.run.status === "paused" ||
      detail?.run.status === "stopped" ||
      detail?.run.status === "cancelled";
    const done =
      record.status === "completed" && detail?.run.status === "completed" && saved !== null;
    const conversations: TaskDetailSnapshot["conversations"][number][] = [
      { scope: { projectId, taskId, kind: "observer", stepId: null }, label: "只读观察" },
    ];
    for (const step of record.snapshot.steps) {
      if (
        detail?.steps.some(
          (actual) =>
            actual.name === `step/${step.id}` &&
            actual.kind === "agent" &&
            actual.threadId !== null,
        )
      )
        conversations.push({
          scope: { projectId, taskId, kind: "step-thread", stepId: step.id },
          label: `${step.name} · 步骤线程`,
        });
    }
    return {
      taskId,
      title: record.input.title ?? taskId,
      workflowVersion: record.workflowVersionId,
      status: done ? "done" : failed ? "failed" : review ? "awaiting-review" : "running",
      completedSteps: steps.filter((step) => step.status === "done").length,
      totalSteps: steps.length,
      graph: {
        steps,
        edges: record.snapshot.steps.flatMap((step) =>
          (step.dependsOn ?? []).map((from) => ({ from, to: step.id })),
        ),
      },
      agentTrail: {
        available: false,
        reason: "AgentTrail 未连接；任务、T3 运行记录和评审仍可使用。",
      },
      activities: (detail?.steps ?? [])
        .filter((step) =>
          record.snapshot.steps.some(
            (candidate) =>
              (step.kind === "agent" && step.name === `step/${candidate.id}`) ||
              (step.kind === "ask" &&
                record.snapshot.review?.stepId === candidate.id &&
                step.name === `review/${candidate.id}`),
          ),
        )
        .map((step) => ({
          id: `${record.runId}/${step.name}/${step.attempts}/${step.status}`,
          kind: step.kind === "ask" ? ("review" as const) : ("step" as const),
          title: step.detail ?? `${step.name} · ${step.status}`,
          time: step.endedAt ?? step.startedAt,
          actor: "T3",
          stepId:
            record.snapshot.steps.find(
              (candidate) =>
                step.name === `step/${candidate.id}` || step.name === `review/${candidate.id}`,
            )?.id ?? null,
        })),
      conversations,
    };
  });
  const targets = Effect.fn("TaskDetail.targets")(function* (
    projectId: string,
    scope: TaskDetailScope,
  ) {
    if (scope.projectId !== undefined && scope.projectId !== projectId) return yield* missing();
    const record = yield* task(projectId, scope.taskId);
    if (scope.kind === "project-assistant") {
      return yield* new TaskDetailError({
        status: 403,
        message: "Root conversations are not served by the internal task adapter",
      });
    }
    if (
      (scope.kind === "observer" && scope.stepId !== null) ||
      (scope.kind === "step-thread" &&
        !record.snapshot.steps.some((step) => step.id === scope.stepId))
    )
      return yield* missing();
    const detail = yield* runtime(record);
    return (detail?.steps ?? [])
      .filter(
        (step) =>
          step.kind === "agent" &&
          step.threadId !== null &&
          record.snapshot.steps.some(
            (candidate) =>
              step.name === `step/${candidate.id}` &&
              (scope.kind === "observer" || candidate.id === scope.stepId),
          ),
      )
      .toSorted(
        (left, right) =>
          record.snapshot.steps.findIndex((step) => left.name === `step/${step.id}`) -
          record.snapshot.steps.findIndex((step) => right.name === `step/${step.id}`),
      )
      .map((step) => ({ projectId, threadId: step.threadId!, environmentId: step.environmentId }));
  });
  return TaskDetail.of({
    snapshot,
    result,
    version: Effect.fn("TaskDetail.version")(function* (projectId, taskId) {
      return (yield* task(projectId, taskId)).snapshot;
    }),
    tasks: Effect.fn("TaskDetail.tasks")(function* (projectId) {
      const rows = yield* workflows.stored("workbench/task/").pipe(Effect.mapError(unavailable));
      const records = yield* Effect.forEach(rows, (row) =>
        decodeTask(row.value).pipe(
          Effect.mapError(() => unavailable({ message: "Invalid durable task record" })),
        ),
      );
      return yield* Effect.forEach(
        records.filter((record) => record.projectId === projectId),
        (record) =>
          Effect.map(snapshot(projectId, record.taskId), ({ taskId, title, status }) => ({
            taskId,
            title,
            status,
          })),
      );
    }),
    history: Effect.fn("TaskDetail.history")(function* (projectId, scope, cursor) {
      const linked = yield* targets(projectId, scope);
      const stepIndex = cursor?.stepIndex ?? 0;
      const target = linked[stepIndex];
      if (!target) {
        if (cursor) return yield* missing();
        return { messages: [], nextCursor: null };
      }
      if (cursor && cursor.binding !== binding(target)) return yield* missing();
      const page = yield* threads
        .history(target, cursor?.afterPosition)
        .pipe(Effect.mapError(unavailable));
      return {
        messages: page.messages,
        nextCursor:
          page.nextPosition !== null
            ? { stepIndex, afterPosition: page.nextPosition, binding: binding(target) }
            : stepIndex + 1 < linked.length
              ? {
                  stepIndex: stepIndex + 1,
                  afterPosition: -1,
                  binding: binding(linked[stepIndex + 1]!),
                }
              : null,
      };
    }),
    send: Effect.fn("TaskDetail.send")(function* (projectId, scope) {
      if (scope.projectId !== undefined && scope.projectId !== projectId) return yield* missing();
      yield* task(projectId, scope.taskId);
      return yield* new TaskDetailError({
        status: 403,
        message: "Internal task conversations are read-only",
      });
    }),
    watch: (projectId, taskId) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const scope = { projectId, taskId, kind: "observer" as const, stepId: null };
          let linked = yield* targets(projectId, scope);
          const runs = workflows.watch.pipe(
            Stream.tap(() =>
              targets(projectId, scope).pipe(
                Effect.map((current) => {
                  linked = current;
                }),
              ),
            ),
          );
          const chat = threads.changes.pipe(
            Stream.filter((id) =>
              linked.some((target) => target.environmentId === null && target.threadId === id),
            ),
            Stream.mapError(unavailable),
          );
          return Stream.concat(
            Stream.make("resync"),
            Stream.merge(
              runs.pipe(Stream.map(() => "resync")),
              chat.pipe(Stream.map(() => "resync")),
            ),
          );
        }),
      ),
  });
});

export const layer = Layer.effect(TaskDetail, make);
