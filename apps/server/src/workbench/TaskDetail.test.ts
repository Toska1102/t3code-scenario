import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import Migration from "../persistence/Migrations/110_Workflows.ts";
import SkippedMigration from "../persistence/Migrations/113_WorkflowSkippedRuns.ts";
import TagsMigration from "../persistence/Migrations/115_WorkflowRunTags.ts";
import SenderMigration from "../persistence/Migrations/117_WorkflowMailSender.ts";
import PoolsMigration from "../persistence/Migrations/118_WorkflowPools.ts";
import { WorkflowAgents } from "../workflows/WorkflowAgents.ts";
import * as WorkflowEngine from "../workflows/WorkflowEngine.ts";
import * as Workflows from "../workflows/Workflows.ts";
import * as WorkflowStore from "../workflows/WorkflowStore.ts";
import { KeyValues, layerKeyValues } from "../workflows/stepServices.ts";
import * as TaskDetail from "./TaskDetail.ts";
import * as TaskDetailThreads from "./TaskDetailThreads.ts";

const testLayer = Layer.mergeAll(
  NodeSqliteClient.layer({ filename: ":memory:" }),
  NodeCrypto.layer,
).pipe(Layer.provideMerge(NodeServices.layer));

const setup = Effect.gen(function* () {
  yield* Migration;
  yield* SkippedMigration;
  yield* TagsMigration;
  yield* SenderMigration;
  yield* PoolsMigration;
  const engine = yield* Layer.build(
    Layer.mergeAll(
      WorkflowStore.layer,
      WorkflowEngine.layer([]).pipe(Layer.provide(Layer.mock(WorkflowAgents)({}))),
    ),
  );
  const workflows = yield* Effect.provide(Workflows.Workflows, engine);
  const store = yield* Effect.provide(WorkflowStore.WorkflowStore, engine);
  const keys = yield* KeyValues.pipe(Effect.provide(layerKeyValues));
  yield* store.runStarted({
    runId: "run-task",
    workflow: "workbench-executor",
    version: 1,
    engineTag: "test",
    idempotencyKey: "dispatch-task",
    input: {},
  });
  yield* keys.set("workbench/task/task", JSON.stringify({
    taskId: "task",
    projectId: "project",
    teamId: "team",
    dispatchKey: "dispatch-task",
    workflowVersionId: "workflow@1",
    executorName: "workbench-executor",
    executorVersion: 1,
    input: { title: "Revised task" },
    status: "launched",
    runId: "run-task",
    createdAt: "2026-11-29T00:00:00Z",
    updatedAt: "2026-11-29T00:00:00Z",
    snapshot: {
      projectId: "project",
      teamId: "team",
      workflowVersionId: "workflow@1",
      steps: [
        { id: "draft", name: "Draft", agentInstanceId: "pi", model: "test", brief: "Write" },
        {
          id: "publish",
          name: "Publish",
          agentInstanceId: "pi",
          model: "test",
          brief: "Publish",
          dependsOn: ["draft"],
        },
      ],
      review: { stepId: "draft", title: "Review draft" },
    },
  }));
  const detail = yield* TaskDetail.TaskDetail.pipe(
    Effect.provide(TaskDetail.layer),
    Effect.provide(engine),
    Effect.provideService(
      TaskDetailThreads.TaskDetailThreads,
      TaskDetailThreads.TaskDetailThreads.of({
        history: (target) =>
          Effect.succeed({
            messages: [
              {
                id: target.threadId,
                role: "assistant" as const,
                text: `${target.environmentId ?? "local"}/${target.threadId}`,
                status: "sent" as const,
              },
            ],
            nextPosition: null,
          }),
        changes: Stream.empty,
      }),
    ),
  );
  return { detail, store };
});

it.effect("projects the latest step attempt without replacing untouched steps", () =>
  Effect.gen(function* () {
    const { detail, store } = yield* setup;
    yield* store.stepStarted("run-task", "step/draft", "agent");
    yield* store.stepEnded("run-task", "step/draft", "completed", null);
    yield* store.stepStarted("run-task", "step/publish", "agent");
    yield* store.stepEnded("run-task", "step/publish", "completed", null);
    yield* store.stepStarted("run-task", "step/draft/attempt/2", "agent");

    const snapshot = yield* detail.snapshot("project", "task");
    expect(snapshot.graph.steps).toMatchObject([
      { id: "draft", status: "running" },
      { id: "publish", status: "done" },
    ]);
    expect(snapshot.completedSteps).toBe(1);
  }).pipe(Effect.provide(testLayer)),
);
