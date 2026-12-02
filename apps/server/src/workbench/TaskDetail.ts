import {
  WorkbenchTask,
  type TaskDetailAttemptEvidence,
  type TaskDetailTaskRecord,
  TaskDetailResult,
  TaskDetailReviewOutput,
  type TaskDetailScope,
  type TaskDetailSnapshot,
  type TaskDetailHistoryCursor,
  type TaskDetailHistoryRequest,
  type TaskDetailHistoryPage,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { currentOpenReviewSteps } from "../../../../packages/workbench-core/src/tasks/workbenchReview.ts";
import * as Workflows from "../workflows/Workflows.ts";
import * as WorkflowStore from "../workflows/WorkflowStore.ts";
import * as TaskDetailThreads from "./TaskDetailThreads.ts";
import { agentTrailAvailability } from "./agentTrailAvailability.ts";
import { attemptEvidence as buildAttemptEvidence } from "./attemptEvidence.ts";

import { ManualRootConversation } from "./ManualRootConversation.ts";
import { WorkbenchDispatchStore } from "./WorkbenchDispatchStore.ts";
import { WorkbenchRuntimeReviews } from "./WorkbenchRuntimeReviews.ts";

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
    readonly reviewOutput: (
      projectId: string,
      taskId: string,
      stepId: string,
      attempt: number,
    ) => Effect.Effect<TaskDetailReviewOutput | null, TaskDetailError>;
    readonly result: (
      projectId: string,
      taskId: string,
    ) => Effect.Effect<TaskDetailResult | null, TaskDetailError>;
    readonly history: (
      projectId: string,
      request: TaskDetailHistoryRequest,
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
const decodeTask = Schema.decodeUnknownEffect(WorkbenchTask);
const decodeResult = Schema.decodeUnknownEffect(TaskDetailResult);
const decodeReviewRequest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      kind: Schema.Literal("review"),
      data: Schema.Struct({
        reviewId: Schema.String,
        attempt: Schema.Number,
        output: Schema.String,
        files: TaskDetailReviewOutput.fields.files,
        taskId: Schema.optional(Schema.String),
      }),
    }),
  ),
);
const binding = (target: TaskDetailThreads.TaskThreadTarget) =>
  JSON.stringify([target.environmentId, target.threadId]);

function historyTarget(record: WorkbenchTask, step: WorkflowStore.WorkflowStep | undefined) {
  if (!step || step.threadId === null) return undefined;
  return {
    projectId: record.snapshot.runtimeProjectId ?? record.projectId,
    threadId: step.threadId,
    environmentId: step.environmentId,
  };
}

const MAX_LOCAL_ATTEMPT_READS = 25;
const ATTEMPT_READ_CONCURRENCY = 4;

const attemptNumber = (name: string, baseName: string) => {
  if (name === baseName) return 1;
  if (!name.startsWith(`${baseName}/attempt/`)) return undefined;
  const suffix = name.slice(`${baseName}/attempt/`.length);
  if (!/^[1-9]\d*$/.test(suffix)) return undefined;
  const attempt = Number(suffix);
  return Number.isSafeInteger(attempt) && attempt > 1 ? attempt : undefined;
};

const latestAttempt = (
  steps: ReadonlyArray<WorkflowStore.WorkflowStep> | undefined,
  baseName: string,
  kind: "agent" | "ask",
) => {
  let latest: WorkflowStore.WorkflowStep | undefined;
  let latestNumber = 0;
  for (const step of steps ?? []) {
    if (step.kind !== kind) continue;
    const attempt = attemptNumber(step.name, baseName);
    if (attempt !== undefined && attempt > latestNumber) {
      latest = step;
      latestNumber = attempt;
    }
  }
  return latest;
};

const make = Effect.gen(function* () {
  const workflows = yield* Workflows.Workflows;
  const store = yield* WorkflowStore.WorkflowStore;
  const threads = yield* TaskDetailThreads.TaskDetailThreads;
  const dispatch = yield* WorkbenchDispatchStore;
  const runtimeReviews = yield* Effect.serviceOption(WorkbenchRuntimeReviews);
  const root = yield* Effect.serviceOption(ManualRootConversation);
  const rootChanges: Stream.Stream<string> = root.pipe(
    Option.match({ onNone: () => Stream.empty, onSome: (value) => value.changes }),
  );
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
    if (
      record.taskId !== taskId ||
      record.projectId !== projectId ||
      !(yield* dispatch.isVisible(projectId, taskId))
    )
      return yield* missing();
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
    includeNativeActivity = true,
  ): Effect.fn.Return<TaskDetailSnapshot, TaskDetailError> {
    const record = yield* task(projectId, taskId);
    const detail = yield* runtime(record);
    const reviews =
      record.snapshot.reviews ?? (record.snapshot.review ? [record.snapshot.review] : []);
    const nodes = [
      ...record.snapshot.steps.map((step) => ({
        id: step.id,
        title: step.name,
        agentName: step.roleName ?? "",
        expectedOutput: step.expectedOutput,
        dependsOn: step.dependsOn ?? [],
        kind: "agent" as const,
        name: `step/${step.id}`,
      })),
      ...reviews.map((review) => ({
        id: review.id ?? `review/${review.stepId}`,
        title: review.title,
        agentName: "",
        expectedOutput: undefined,
        dependsOn: review.dependsOn ?? [review.stepId],
        kind: "ask" as const,
        name: `review/${review.id ?? review.stepId}`,
      })),
    ];
    const reviewState = Option.isSome(runtimeReviews)
      ? yield* runtimeReviews.value.read(taskId)
      : undefined;
    const currentSteps = new Map(
      nodes.map((node) => {
        const actual = latestAttempt(detail?.steps, node.name, node.kind);
        const attempt = reviewState?.stepRuns[node.id]?.attempt ?? 1;
        return [
          node.id,
          actual && (attemptNumber(actual.name, node.name) ?? 0) >= attempt ? actual : undefined,
        ];
      }),
    );
    const dependents = new Map<string, string[]>();
    const blocked = new Set<string>();
    for (const node of nodes) {
      const actual = currentSteps.get(node.id);
      if (actual?.status === "failed") blocked.add(node.id);
      if (actual) continue;
      for (const upstream of node.dependsOn) {
        const downstream = dependents.get(upstream) ?? [];
        downstream.push(node.id);
        dependents.set(upstream, downstream);
      }
    }
    for (const upstream of blocked) {
      for (const downstream of dependents.get(upstream) ?? []) blocked.add(downstream);
    }
    const openGates = currentOpenReviewSteps(reviewState);
    const steps = nodes.map((node) => {
      const actual = currentSteps.get(node.id);
      const reviewRun = node.kind === "ask" ? reviewState?.stepRuns[node.id] : undefined;
      return {
        id: node.id,
        title: node.title,
        agentName: node.agentName,
        kind: node.kind === "ask" ? ("humanReview" as const) : ("execution" as const),
        ...(node.expectedOutput && { expectedOutput: node.expectedOutput }),
        ...(actual && { lastActivityAt: actual.endedAt ?? actual.startedAt }),
        attempt: Math.max(
          reviewState?.stepRuns[node.id]?.attempt ?? 1,
          attemptNumber(actual?.name ?? "", node.name) ?? 1,
        ),
        status:
          reviewRun?.status === "approved" || (!reviewRun && actual?.status === "completed")
            ? ("done" as const)
            : openGates.has(node.id)
              ? ("waiting-review" as const)
              : actual?.status === "failed"
                ? ("failed" as const)
                : actual && !reviewRun
                  ? node.kind === "ask"
                    ? ("waiting-review" as const)
                    : ("running" as const)
                  : blocked.has(node.id)
                    ? ("blocked" as const)
                    : ("pending" as const),
      };
    });
    const saved =
      record.status === "completed" &&
      detail?.run.status === "completed" &&
      (yield* stored(`workbench/result/${taskId}`)) !== undefined;
    const review = steps.some((step) => step.status === "waiting-review");
    const terminalFailure =
      record.status === "failed" ||
      detail?.run.status === "stopped" ||
      detail?.run.status === "cancelled";
    const paused = detail?.run.status === "paused";
    const pendingDelivery = !saved && detail?.run.status === "completed";
    const conversations: TaskDetailSnapshot["conversations"][number][] = [];
    if (Option.isSome(root)) {
      conversations.push({
        scope: { projectId, taskId, kind: "project-assistant", stepId: null },
        label: "根节点会话",
      });
    }
    conversations.push({
      scope: { projectId, taskId, kind: "observer", stepId: null },
      label: "只读观察",
    });
    for (const step of record.snapshot.steps) {
      const actual = currentSteps.get(step.id);
      if (actual && actual.threadId !== null)
        conversations.push({
          scope: { projectId, taskId, kind: "step-thread", stepId: step.id },
          label: `${step.name} · 步骤线程`,
        });
    }
    const stepsById = new Map(steps.map((step) => [step.id, step]));
    const attempts = (detail?.steps ?? []).flatMap((step) => {
      if (step.kind !== "agent" && step.kind !== "ask") return [];
      const matches = nodes.filter(
        (node) => node.kind === step.kind && attemptNumber(step.name, node.name) !== undefined,
      );
      const node = matches.length === 1 ? matches[0] : undefined;
      const attempt = node ? attemptNumber(step.name, node.name) : undefined;
      const stepId = node?.id ?? null;
      const current = node ? stepsById.get(node.id) : undefined;
      const journal = {
        id: `${record.runId}/${step.name}/${step.attempts}/${step.status}`,
        kind: step.kind === "ask" ? ("review" as const) : ("step" as const),
        title:
          stepId === null
            ? "未关联的 T3 运行记录"
            : (step.detail ?? `${step.name} · ${step.status}`),
        time: step.endedAt ?? step.startedAt,
        actor: "T3",
        stepId,
        ...(attempt !== undefined && { attempt }),
      };
      const target =
        node && step.kind === "agent" && step.threadId && step.turnId
          ? {
              projectId: record.snapshot.runtimeProjectId ?? projectId,
              threadId: step.threadId,
              environmentId: step.environmentId,
              turnId: step.turnId,
              stepId: node.id,
              ...(step.attempts > 1 && { notBefore: step.startedAt }),
            }
          : undefined;
      return [{ step, node, attempt, journal, current, target }];
    });
    const linked = attempts.flatMap((entry) => {
      const { target } = entry;
      return target
        ? [{ ...entry, target, key: JSON.stringify([binding(target), target.turnId]) }]
        : [];
    });
    const turnBindings = new Set<string>();
    const ambiguousTurns = new Set<string>();
    for (const { key } of linked) {
      if (turnBindings.has(key)) ambiguousTurns.add(key);
      turnBindings.add(key);
    }
    const local = linked.filter((entry) => entry.target.environmentId === null);
    const readActivity = threads.activity;
    const activityGroups = new Map(
      includeNativeActivity && readActivity
        ? yield* Effect.forEach(
            local
              .filter(({ key }) => !ambiguousTurns.has(key))
              .sort(
                (left, right) =>
                  Number(right.current?.attempt === right.attempt) -
                    Number(left.current?.attempt === left.attempt) ||
                  right.journal.time.localeCompare(left.journal.time),
              )
              .slice(0, MAX_LOCAL_ATTEMPT_READS),
            (entry) =>
              readActivity(entry.target).pipe(
                Effect.orElseSucceed(() => undefined),
                Effect.map((activity) => [entry.step.name, activity] as const),
              ),
            { concurrency: ATTEMPT_READ_CONCURRENCY },
          )
        : [],
    );
    const evidenceByStep = new Map<string, TaskDetailAttemptEvidence>();
    const attemptEvidence: TaskDetailAttemptEvidence[] = [];
    const inactiveStatus = terminalFailure
      ? detail?.run.status === "cancelled"
        ? "cancelled"
        : "failed"
      : paused
        ? "paused"
        : detail?.run.status === "completed"
          ? "superseded"
          : undefined;
    for (const { node, step, attempt, journal, current, target } of attempts) {
      if (!node || attempt === undefined) continue;
      const isCurrent = current?.attempt === attempt;
      const status =
        step.status === "completed"
          ? "done"
          : step.status === "failed"
            ? "failed"
            : !isCurrent
              ? "superseded"
              : (inactiveStatus ?? current.status);
      const thread = activityGroups.get(step.name);
      const evidence = buildAttemptEvidence({
        stepId: node.id,
        attempt,
        status,
        journal: [journal],
        ...(status === "waiting-review" && { waitReason: "approval" }),
        ...(thread !== undefined && { thread }),
        ...(target && { environmentId: target.environmentId }),
      });
      attemptEvidence.push(evidence);
      if (isCurrent) evidenceByStep.set(node.id, evidence);
    }
    for (const node of nodes) {
      if (evidenceByStep.has(node.id)) continue;
      const step = stepsById.get(node.id)!;
      const waitingOnDependency = node.dependsOn.some((id) => stepsById.get(id)?.status !== "done");
      const evidence = buildAttemptEvidence({
        stepId: node.id,
        attempt: step.attempt,
        status: inactiveStatus ?? step.status,
        journal: [],
        ...(!inactiveStatus && waitingOnDependency && { waitReason: "dependency" }),
      });
      attemptEvidence.push(evidence);
      evidenceByStep.set(node.id, evidence);
    }
    const activities: TaskDetailSnapshot["activities"][number][] = attempts.map(
      ({ journal }) => journal,
    );
    // Compose persisted plan, dispatch and delivery facts from existing records; absent
    // history stays absent rather than being inferred.
    const savedResultOption =
      record.status === "completed" && detail?.run.status === "completed"
        ? yield* stored(`workbench/result/${taskId}`).pipe(
            Effect.mapError(unavailable),
            Effect.flatMap((value) =>
              value === undefined
                ? Effect.succeed(Option.none<TaskDetailResult>())
                : decodeResult(value).pipe(
                    Effect.asSome,
                    Effect.orElseSucceed(() => Option.none()),
                  ),
            ),
          )
        : Option.none();
    const savedResult = Option.getOrUndefined(savedResultOption);
    const taskFacts: TaskDetailSnapshot["activities"][number][] = [
      {
        id: `plan/${record.workflowVersionId}`,
        kind: "plan",
        title: `已确认计划 · ${record.workflowVersionId}`,
        time: record.createdAt,
        actor: "T3",
        stepId: null,
      },
    ];
    if (record.runId !== undefined && detail)
      taskFacts.push({
        id: `dispatch/${record.runId}`,
        kind: "dispatch",
        title: `已派发执行 · ${record.runId}`,
        time: detail.run.startedAt,
        actor: "T3",
        stepId: null,
      });
    if (savedResult)
      taskFacts.push({
        id: `delivery/${savedResult.resultId}`,
        kind: "delivery",
        title: `正式交付 · ${savedResult.resultId}`,
        time: savedResult.savedAt,
        actor: "T3",
        stepId: null,
      });
    activities.unshift(...taskFacts);
    const nativeIds = new Set<string>();
    for (const evidence of attemptEvidence) {
      for (const activity of evidence.activities.slice(1)) {
        if (nativeIds.has(activity.id)) continue;
        nativeIds.add(activity.id);
        activities.push(activity);
      }
    }
    const stepAgentTrail = Object.fromEntries(
      steps
        .filter((step) => step.kind === "execution")
        .map((step) => [
          step.id,
          { attempt: step.attempt, status: evidenceByStep.get(step.id)!.agentTrail },
        ]),
    );
    return {
      taskId,
      title: record.input.title ?? taskId,
      workflowVersion: record.workflowVersionId,
      planOrigin: "workflow",
      ...(record.snapshot.deliverable && { deliverable: record.snapshot.deliverable }),
      ...(record.snapshot.deliverableStepId && {
        deliverableStepId: record.snapshot.deliverableStepId,
      }),
      input: record.input,
      materialIds: record.materialIds ?? [],
      status: saved
        ? "done"
        : detail?.run.status === "cancelled"
          ? "cancelled"
          : terminalFailure || steps.some((step) => step.status === "failed")
            ? "failed"
            : paused
              ? "paused"
              : pendingDelivery
                ? "pending-delivery"
                : review
                  ? "awaiting-review"
                  : "running",
      completedSteps: steps.filter((step) => step.status === "done").length,
      totalSteps: steps.length,
      graph: {
        steps: steps.map((step) => {
          const lastActivityAt = evidenceByStep.get(step.id)?.lastActivityAt;
          return lastActivityAt ? { ...step, lastActivityAt } : step;
        }),
        edges: nodes.flatMap((node) => node.dependsOn.map((from) => ({ from, to: node.id }))),
      },
      agentTrail: attemptEvidence.some((entry) => entry.agentTrail.available)
        ? { available: true }
        : agentTrailAvailability(
            linked.length > 0 && local.length === 0
              ? "remote"
              : attemptEvidence.some((entry) => entry.agentTrail.reasonCode === "not_connected")
                ? "not_connected"
                : "unlinked",
          ),
      activities,
      conversations,
      ...(includeNativeActivity && { attemptEvidence }),
      stepAgentTrail,
    };
  });
  const historySelection = Effect.fn("TaskDetail.historySelection")(function* (
    projectId: string,
    scope: TaskDetailHistoryRequest,
  ) {
    if (scope.projectId !== undefined && scope.projectId !== projectId) return yield* missing();
    const record = yield* task(projectId, scope.taskId);
    if (scope.kind === "project-assistant") {
      return yield* new TaskDetailError({
        status: 403,
        message: "Root conversations are not served by the internal task adapter",
      });
    }
    if (scope.kind === "step-thread" && scope.attempt !== undefined) {
      const step = record.snapshot.steps.find((step) => step.id === scope.stepId);
      const reviews =
        record.snapshot.reviews ?? (record.snapshot.review ? [record.snapshot.review] : []);
      const review = reviews.find(
        (review) => (review.id ?? `review/${review.stepId}`) === scope.stepId,
      );
      const name = step ? `step/${step.id}` : review && `review/${review.id ?? review.stepId}`;
      if (name === undefined) return yield* missing();
      const kind = step ? "agent" : "ask";
      const detail = yield* runtime(record);
      const actual = detail?.steps.find(
        (entry) => entry.kind === kind && attemptNumber(entry.name, name) === scope.attempt,
      );
      const target = step ? historyTarget(record, actual) : undefined;
      const output = actual?.result ?? undefined;
      const failureSummary = actual?.status === "failed" ? actual.detail || undefined : undefined;
      return {
        linked: target ? [target] : [],
        stepDetails:
          output !== undefined || failureSummary !== undefined
            ? {
                ...(output !== undefined && { output }),
                ...(failureSummary !== undefined && { failureSummary }),
              }
            : undefined,
      };
    }
    if (
      (scope.kind === "observer" && scope.stepId !== null) ||
      (scope.kind === "step-thread" &&
        !record.snapshot.steps.some((step) => step.id === scope.stepId))
    )
      return yield* missing();
    return { linked: yield* linkedTargets(record, scope.stepId), stepDetails: undefined };
  });
  const linkedTargets = Effect.fn("TaskDetail.linkedTargets")(function* (
    record: WorkbenchTask,
    stepId: string | null,
  ) {
    const detail = yield* runtime(record);
    return record.snapshot.steps.flatMap((step) => {
      if (stepId !== null && step.id !== stepId) return [];
      const target = historyTarget(
        record,
        latestAttempt(detail?.steps, `step/${step.id}`, "agent"),
      );
      return target ? [target] : [];
    });
  });
  return TaskDetail.of({
    snapshot,
    result,
    reviewOutput: Effect.fn("TaskDetail.reviewOutput")(
      function* (projectId, taskId, stepId, attempt) {
        const record = yield* task(projectId, taskId);
        const reviews =
          record.snapshot.reviews ?? (record.snapshot.review ? [record.snapshot.review] : []);
        const review = reviews.find((entry) => (entry.id ?? `review/${entry.stepId}`) === stepId);
        if (!review || !record.runId) return null;
        const owned = yield* store.runByKey(record.executorName, record.dispatchKey);
        if (owned?.run_id !== record.runId || Number(owned.version) !== record.executorVersion)
          return yield* missing();
        const wait = yield* store.waitAt({
          runId: record.runId,
          wait: `review/${review.id ?? review.stepId}${attempt === 1 ? "" : `/attempt/${attempt}`}`,
        });
        if (!wait?.request_json) return null;
        const { data } = yield* decodeReviewRequest(wait.request_json).pipe(
          Effect.mapError(unavailable),
        );
        if (
          data.reviewId !== stepId ||
          data.attempt !== attempt ||
          (data.taskId !== undefined && data.taskId !== taskId)
        )
          return yield* missing();
        return { stepId, attempt, text: data.output, files: data.files };
      },
    ),
    version: Effect.fn("TaskDetail.version")(function* (projectId, taskId) {
      return (yield* task(projectId, taskId)).snapshot;
    }),
    tasks: Effect.fn("TaskDetail.tasks")(function* (projectId) {
      if (!(yield* dispatch.isVisible(projectId))) return yield* missing();
      const rows = yield* workflows.stored("workbench/task/").pipe(Effect.mapError(unavailable));
      const records = yield* Effect.forEach(rows, (row) =>
        decodeTask(row.value).pipe(
          Effect.mapError(() => unavailable({ message: "Invalid durable task record" })),
        ),
      );
      const visible = records.filter((record) => record.projectId === projectId);
      return yield* Effect.forEach(visible, (record) =>
        snapshot(projectId, record.taskId, false).pipe(
          Effect.map(({ taskId, title, status }) => [{ taskId, title, status }]),
          Effect.catchIf(
            (error) => error.status === 404,
            () => Effect.succeed([]),
          ),
        ),
      ).pipe(Effect.map((entries) => entries.flat()));
    }),
    history: Effect.fn("TaskDetail.history")(function* (projectId, request, cursor) {
      const { linked, stepDetails } = yield* historySelection(projectId, request);
      const details = !cursor && stepDetails ? { stepDetails } : {};
      const empty = { messages: [], nextCursor: null, ...details };
      const stepIndex = cursor?.stepIndex ?? 0;
      const target = linked[stepIndex];
      if (!target) {
        if (cursor) return yield* missing();
        return empty;
      }
      if (cursor && cursor.binding !== binding(target)) return yield* missing();
      return yield* threads.history(target, cursor?.afterPosition).pipe(
        Effect.map((page) => ({
          messages: page.messages,
          ...details,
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
        })),
        Effect.catch((cause) => {
          const error = unavailable(cause);
          return details.stepDetails
            ? Effect.succeed({ ...empty, historyError: error.message })
            : Effect.fail(error);
        }),
      );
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
          const taskChanges = yield* dispatch.subscribe;
          let record = yield* task(projectId, taskId);
          let linked = yield* linkedTargets(record, null);
          const events = Stream.merge(
            workflows.runChanges.pipe(
              Stream.filter((runId) => runId === null || runId === record.runId),
            ),
            taskChanges.pipe(
              Stream.filter((changedTaskId) => changedTaskId === taskId),
              Stream.map(() => null),
            ),
          );
          const execution = events.pipe(
            Stream.mapEffect(
              Effect.fnUntraced(function* (runId) {
                if (runId === null) record = yield* task(projectId, taskId);
                linked = yield* linkedTargets(record, null);
                return "resync";
              }),
            ),
          );
          const chat = threads.changes.pipe(
            Stream.filter((id) =>
              linked.some((target) => target.environmentId === null && target.threadId === id),
            ),
            Stream.mapError(unavailable),
            Stream.map(() => "resync"),
          );
          const root = rootChanges.pipe(
            Stream.filter((changedTaskId) => changedTaskId === taskId),
            Stream.map(() => "resync"),
          );
          return Stream.merge(execution, Stream.merge(chat, root)).pipe(
            Stream.tap(() =>
              Effect.filterOrFail(
                dispatch.isVisible(projectId, taskId),
                (visible) => visible,
                missing,
              ),
            ),
          );
        }),
      ),
  });
});

export const layer = Layer.effect(TaskDetail, make);
