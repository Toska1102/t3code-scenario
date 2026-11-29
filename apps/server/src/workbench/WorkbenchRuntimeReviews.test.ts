import * as NodeSqlite from "node:sqlite";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import * as Workflows from "../workflows/Workflows.ts";
import { createWorkbenchReviewSqliteStore } from "../../../../packages/workbench-adapters/src/sqlite/workbenchReviewSqliteStore.ts";
import { createWorkbenchReviewService } from "../../../../packages/workbench-core/src/tasks/workbenchReviewService.ts";
import { ExecutionSnapshot, WorkbenchTask } from "./WorkbenchSchema.ts";
import { make } from "./WorkbenchRuntimeReviews.ts";
import { isSqliteBusy } from "./workbenchSqlite.ts";

it.effect("step completion opens review after a concurrent SQLite writer releases its lock", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const filename = yield* fs.makeTempFileScoped({ prefix: "workbench-review-" });
    const open = Effect.acquireRelease(
      Effect.sync(() => new NodeSqlite.DatabaseSync(filename)),
      (connection) => Effect.sync(() => connection.close()),
    );
    const database = yield* open;
    const writer = yield* open;
    const store = createWorkbenchReviewSqliteStore(database, { busyTimeoutMs: 0 });
    const blocked = yield* Deferred.make<void>();
    const service = createWorkbenchReviewService({
      store: {
        ...store,
        mutateTask: (taskId, mutate) => {
          try {
            return store.mutateTask(taskId, mutate);
          } catch (cause) {
            if (isSqliteBusy(cause)) Deferred.doneUnsafe(blocked, Effect.void);
            throw cause;
          }
        },
      },
    });
    const runtime = make(service, Effect.succeed([]));
    yield* runtime.ensure(
      "task",
      new ExecutionSnapshot({
        workflowVersionId: "version",
        projectId: "project",
        teamId: "team",
        steps: [
          { id: "draft", name: "Draft", agentInstanceId: "fixture", model: "m", brief: "Draft" },
        ],
        review: { title: "Review", stepId: "draft", reviewerId: "reviewer" },
      }),
    );
    const completionScope = yield* Effect.scope;
    const completion = yield* Effect.gen(function* () {
      yield* Effect.acquireRelease(
        Effect.sync(() => writer.exec("BEGIN IMMEDIATE")),
        () => Effect.sync(() => writer.exec("ROLLBACK")),
      );
      const completion = yield* Effect.forkIn(
        runtime.complete("task", "draft", 1),
        completionScope,
        { startImmediately: true },
      );
      yield* Deferred.await(blocked);
      expect(service.listOpenReviews()).toEqual([]);
      return completion;
    }).pipe(Effect.scoped);
    yield* TestClock.adjust("25 millis");
    yield* Fiber.join(completion);
    const state = service.getTask("task");
    expect(state?.stepRuns.draft).toMatchObject({ attempt: 1, status: "succeeded" });
    expect(service.listOpenReviews()).toMatchObject([{ stepId: "review/draft", attempt: 1 }]);
    yield* runtime.complete("task", "draft", 1);
    expect(service.getTask("task")).toEqual(state);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("manual review DAGs gate joins and invalidate only dependent reviews on return", () =>
  Effect.gen(function* () {
    const database = yield* Effect.acquireRelease(
      Effect.sync(() => new NodeSqlite.DatabaseSync(":memory:")),
      (connection) => Effect.sync(() => connection.close()),
    );
    const service = createWorkbenchReviewService({
      store: createWorkbenchReviewSqliteStore(database),
    });
    const runtime = make(service, Effect.succeed([]));
    const snapshot = new ExecutionSnapshot({
      workflowVersionId: "version-dag",
      projectId: "project",
      teamId: "team",
      steps: [
        { id: "draft", name: "Draft", agentInstanceId: "fixture", model: "model", brief: "Draft" },
        {
          id: "evidence",
          name: "Evidence",
          agentInstanceId: "fixture",
          model: "model",
          brief: "Evidence",
        },
        {
          id: "publish",
          name: "Publish",
          agentInstanceId: "fixture",
          model: "model",
          brief: "Publish",
          dependsOn: ["editorial"],
        },
      ],
      reviews: [
        {
          id: "editorial",
          title: "Editorial",
          stepId: "draft",
          dependsOn: ["draft", "evidence"],
          reviewerId: "editor",
        },
        {
          id: "legal",
          title: "Legal",
          stepId: "evidence",
          dependsOn: ["evidence"],
          reviewerId: "counsel",
        },
        {
          id: "release",
          title: "Release",
          stepId: "publish",
          dependsOn: ["publish", "legal"],
          reviewerId: "releaser",
        },
      ],
    });
    yield* runtime.ensure("dag-task", snapshot);
    yield* runtime.complete("dag-task", "draft", 1);
    expect(service.listOpenReviews()).toHaveLength(0);
    yield* runtime.complete("dag-task", "evidence", 1);
    expect(
      service
        .listOpenReviews()
        .map((review) => review.stepId)
        .sort(),
    ).toEqual(["editorial", "legal"]);
    service.decideReview(
      { taskId: "dag-task", stepId: "legal", attempt: 1, decision: "approve" },
      { actorId: "deputy" },
    );
    service.decideReview(
      {
        taskId: "dag-task",
        stepId: "editorial",
        attempt: 1,
        decision: "return",
        returnToStepId: "draft",
        reason: "Correct the argument",
      },
      { actorId: "editor" },
    );
    expect(Option.getOrThrow(yield* runtime.decision("dag-task", "editorial", 1)).status).toBe(
      "returned",
    );
    expect(service.getTask("dag-task")?.stepRuns.legal).toMatchObject({
      attempt: 1,
      status: "approved",
    });
    expect(yield* runtime.approvalsCurrent("dag-task", [{ stepId: "editorial", attempt: 1 }])).toBe(
      false,
    );
    expect(yield* runtime.approvalsCurrent("dag-task", [{ stepId: "legal", attempt: 1 }])).toBe(
      true,
    );
    expect(service.getTask("dag-task")?.stepRuns.publish).toMatchObject({
      attempt: 2,
      status: "pending",
    });
    yield* runtime.complete("dag-task", "draft", 1);
    yield* runtime.complete("dag-task", "draft", 2);
    service.decideReview(
      { taskId: "dag-task", stepId: "editorial", attempt: 2, decision: "approve" },
      { actorId: "editor" },
    );
    yield* runtime.complete("dag-task", "publish", 2);
    expect(service.listOpenReviews().map((review) => review.stepId)).toEqual(["release"]);
  }).pipe(Effect.scoped),
);

it.effect(
  "recovery wakes exact durable review attempts including an invalidated parallel wait",
  () =>
    Effect.gen(function* () {
      const database = yield* Effect.acquireRelease(
        Effect.sync(() => new NodeSqlite.DatabaseSync(":memory:")),
        (connection) => Effect.sync(() => connection.close()),
      );
      const service = createWorkbenchReviewService({
        store: createWorkbenchReviewSqliteStore(database),
      });
      const snapshot = new ExecutionSnapshot({
        workflowVersionId: "version",
        projectId: "project",
        teamId: "team",
        steps: [
          { id: "draft", name: "Draft", agentInstanceId: "agent", model: "model", brief: "Draft" },
        ],
        reviews: [
          {
            id: "editorial",
            title: "Editorial",
            stepId: "draft",
            dependsOn: ["draft"],
            reviewerId: "editor",
          },
          {
            id: "legal",
            title: "Legal",
            stepId: "draft",
            dependsOn: ["draft"],
            reviewerId: "counsel",
          },
        ],
      });
      const task = new WorkbenchTask({
        taskId: "task",
        dispatchKey: "key",
        projectId: "project",
        teamId: "team",
        workflowVersionId: "version",
        executorName: "executor",
        executorVersion: 1,
        input: {},
        snapshot,
        status: "launched",
        runId: "run",
        createdAt: "now",
        updatedAt: "now",
      });
      const runtime = make(service, Effect.succeed([task]));
      yield* runtime.ensure(task.taskId, snapshot);
      yield* runtime.complete(task.taskId, "draft", 1);
      service.decideReview(
        {
          taskId: task.taskId,
          stepId: "editorial",
          attempt: 1,
          decision: "return",
          returnToStepId: "draft",
          reason: "Correct evidence",
        },
        { actorId: "deputy" },
      );
      expect(Option.getOrThrow(yield* runtime.decision(task.taskId, "legal", 1)).status).toBe(
        "invalidated",
      );
      const signals: Array<{ address: unknown; value: unknown; options: unknown }> = [];
      const workflows = Workflows.Workflows.of({
        ...Workflows.off,
        signal: (address, value, options) =>
          Effect.sync(() => {
            signals.push({ address, value, options });
            return "delivered" as const;
          }),
      });
      yield* runtime.wakePending(workflows);
      expect(signals).toEqual([
        {
          address: { runId: "run", wait: "review/editorial" },
          value: { choice: "return:draft", reason: "Correct evidence" },
          options: { id: "workbench-review:task:editorial:1", answeredBy: "deputy" },
        },
        {
          address: { runId: "run", wait: "review/legal" },
          value: { choice: "rework" },
          options: { id: "workbench-review:task:legal:1" },
        },
      ]);
      yield* runtime.wakePending(workflows);
      expect(signals.slice(2)).toEqual(signals.slice(0, 2));
    }).pipe(Effect.scoped),
);

it.effect(
  "manual reviews audit deputies, reject stale decisions, and retain independent work during rework",
  () =>
    Effect.gen(function* () {
      const database = yield* Effect.acquireRelease(
        Effect.sync(() => new NodeSqlite.DatabaseSync(":memory:")),
        (db) => Effect.sync(() => db.close()),
      );
      const service = createWorkbenchReviewService({
        store: createWorkbenchReviewSqliteStore(database),
      });
      const runtime = make(service, Effect.succeed([]));
      const snapshot = new ExecutionSnapshot({
        workflowVersionId: "version-1",
        projectId: "project",
        teamId: "team",
        steps: [
          {
            id: "draft",
            name: "Draft",
            agentInstanceId: "fixture",
            model: "model",
            brief: "Draft",
          },
          {
            id: "final",
            name: "Final",
            agentInstanceId: "fixture",
            model: "model",
            brief: "Finalize",
            dependsOn: ["draft"],
          },
          {
            id: "independent",
            name: "Independent",
            agentInstanceId: "fixture",
            model: "model",
            brief: "Independent",
          },
        ],
        review: {
          title: "Review",
          stepId: "final",
          reviewerId: "assigned",
          ownerNodeId: "reviewer",
        },
      });
      yield* runtime.ensure("task", snapshot);
      yield* runtime.complete("task", "draft", 1);
      yield* runtime.complete("task", "final", 1);
      yield* runtime.complete("task", "independent", 1);
      expect(service.listOpenReviews({ reviewerId: "assigned" })).toHaveLength(1);
      expect(Option.isNone(yield* runtime.decision("task", "final", 1))).toBe(true);
      service.decideReview(
        {
          taskId: "task",
          stepId: "review/final",
          attempt: 1,
          decision: "return",
          returnToStepId: "draft",
          reason: "Correct the evidence",
          requestId: "return-1",
        },
        { actorId: "deputy" },
      );
      const returned = Option.getOrThrow(yield* runtime.decision("task", "final", 1));
      expect(returned).toMatchObject({
        assignedReviewerId: "assigned",
        decidedByActorId: "deputy",
        status: "returned",
        returnToStepId: "draft",
      });
      expect(service.getTask("task")?.stepRuns.independent).toMatchObject({
        attempt: 1,
        status: "succeeded",
      });
      expect(service.getTask("task")?.stepRuns.draft).toMatchObject({ attempt: 2 });
      yield* runtime.ensure("task", snapshot);
      yield* runtime.complete("task", "draft", 1);
      expect(service.getTask("task")?.stepRuns.draft).toMatchObject({
        attempt: 2,
        status: "pending",
      });
      yield* runtime.complete("task", "draft", 2);
      yield* runtime.complete("task", "final", 2);
      expect(() =>
        service.decideReview(
          { taskId: "task", stepId: "review/final", attempt: 1, decision: "approve" },
          { actorId: "deputy" },
        ),
      ).toThrow();
      service.decideReview(
        {
          taskId: "task",
          stepId: "review/final",
          attempt: 2,
          decision: "approve",
          requestId: "approve-2",
        },
        { actorId: "deputy" },
      );
      expect(Option.getOrThrow(yield* runtime.decision("task", "final", 2)).status).toBe(
        "approved",
      );
    }).pipe(Effect.scoped),
);
