import { SnapshotReview } from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import type { WorkbenchTask } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import Migration from "../persistence/Migrations/110_Workflows.ts";
import SkippedMigration from "../persistence/Migrations/113_WorkflowSkippedRuns.ts";
import TagsMigration from "../persistence/Migrations/115_WorkflowRunTags.ts";
import SenderMigration from "../persistence/Migrations/117_WorkflowMailSender.ts";
import PoolsMigration from "../persistence/Migrations/118_WorkflowPools.ts";
import { WorkflowAgents } from "../workflows/WorkflowAgents.ts";
import * as WorkflowEngine from "../workflows/WorkflowEngine.ts";
import * as WorkflowStore from "../workflows/WorkflowStore.ts";
import { KeyValues, layerKeyValues } from "../workflows/stepServices.ts";
import * as TaskDetail from "./TaskDetail.ts";
import * as TaskDetailThreads from "./TaskDetailThreads.ts";
import * as DispatchStore from "./WorkbenchDispatchStore.ts";
import { ExecutorOutcome } from "./WorkbenchSchema.ts";

const testLayer = Layer.mergeAll(
  NodeSqliteClient.layer({ filename: ":memory:" }),
  NodeCrypto.layer,
).pipe(Layer.provideMerge(NodeServices.layer));

const setup = (snapshot: Partial<WorkbenchTask["snapshot"]> = {}, launched = true) =>
  Effect.gen(function* () {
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
    yield* keys.set(
      "workbench/task/task",
      JSON.stringify({
        taskId: "task",
        projectId: "project",
        teamId: "team",
        dispatchKey: "dispatch-task",
        workflowVersionId: "workflow@1",
        executorName: "workbench-executor",
        executorVersion: 1,
        input: { title: "Revised task" },
        status: launched ? "launched" : "registered",
        ...(launched ? { runId: "run-task" } : {}),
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
          ...snapshot,
        },
      }),
    );
    yield* keys.set("workbench/by-key/dispatch-task", "task");
    const dispatch = yield* DispatchStore.WorkbenchDispatchStore.pipe(
      Effect.provide(DispatchStore.layer.pipe(Layer.provide(layerKeyValues))),
    );
    const detail = yield* TaskDetail.TaskDetail.pipe(
      Effect.provide(TaskDetail.layer),
      Effect.provideService(DispatchStore.WorkbenchDispatchStore, dispatch),
      Effect.provide(engine),
      Effect.provideService(
        TaskDetailThreads.TaskDetailThreads,
        TaskDetailThreads.TaskDetailThreads.of({
          history: (target, afterPosition = -1) =>
            Effect.succeed({
              messages:
                afterPosition === -1
                  ? [
                      {
                        id: `${target.projectId}/${target.threadId}`,
                        role: "assistant" as const,
                        text: `${target.environmentId ?? "local"}/${target.threadId}`,
                        status: "sent" as const,
                      },
                    ]
                  : [],
              nextPosition: afterPosition === -1 ? 0 : null,
            }),
          changes: Stream.empty,
        }),
      ),
    );
    return { detail, store, dispatch };
  });

it.effect("observes a task's launch binding and final result on an already-open stream", () =>
  Effect.gen(function* () {
    const { detail, store, dispatch } = yield* setup({}, false);
    const updates = yield* Queue.unbounded<string>();
    yield* detail.watch("project", "task").pipe(
      Stream.runForEach((event) => Queue.offer(updates, event)),
      Effect.forkScoped,
    );
    expect(yield* Queue.take(updates)).toBe("resync");
    yield* dispatch.markLaunched("dispatch-task", "run-task");
    expect(yield* Queue.take(updates)).toBe("resync");
    yield* store.stepStarted("run-task", "step/draft", "agent");
    expect(yield* Queue.take(updates)).toBe("resync");
    expect(yield* detail.snapshot("project", "task")).toMatchObject({
      graph: { steps: [expect.objectContaining({ status: "running" }), expect.anything()] },
    });
    yield* store.runEnded("run-task", "completed", null, null);
    expect(yield* Queue.take(updates)).toBe("resync");
    expect(yield* detail.snapshot("project", "task")).toMatchObject({ status: "pending-delivery" });
    yield* dispatch.settle("task", {
      kind: "completed",
      result: new ExecutorOutcome({ summary: "Draft", text: "Saved result" }),
    });
    expect(yield* Queue.take(updates)).toBe("resync");
    expect(yield* detail.snapshot("project", "task")).toMatchObject({ status: "done" });
  }).pipe(Effect.provide(testLayer)),
);

it.effect("projects the latest step attempt without replacing untouched steps", () =>
  Effect.gen(function* () {
    const { detail, store } = yield* setup();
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

it.effect("projects the current review and retains every valid step and review activity", () =>
  Effect.gen(function* () {
    const { detail, store } = yield* setup();
    yield* store.stepStarted("run-task", "step/draft", "agent");
    yield* store.stepEnded("run-task", "step/draft", "completed", "Original draft");
    yield* store.stepStarted("run-task", "review/draft", "ask");
    yield* store.stepEnded("run-task", "review/draft", "completed", "Returned for revision");
    yield* store.stepStarted("run-task", "step/draft/attempt/2", "agent");
    yield* store.stepEnded("run-task", "step/draft/attempt/2", "completed", "Revised draft");
    yield* store.stepStarted("run-task", "review/draft/attempt/2", "ask");
    yield* store.stepStarted("run-task", "review/publish/attempt/2", "ask");
    yield* store.stepStarted("run-task", "step/hidden/attempt/2", "agent");
    yield* store.stepStarted("run-task", "review/draft/attempt/3", "agent");

    const snapshot = yield* detail.snapshot("project", "task");
    expect(snapshot.status).toBe("awaiting-review");
    expect(snapshot.activities).toMatchObject([
      { kind: "step", stepId: "draft", title: "Original draft" },
      { kind: "review", stepId: "draft", title: "Returned for revision" },
      { kind: "step", stepId: "draft", title: "Revised draft" },
      { kind: "review", stepId: "draft", title: "review/draft/attempt/2 · running" },
      { kind: "review", stepId: null, title: "未关联的 T3 运行记录" },
      { kind: "step", stepId: null, title: "未关联的 T3 运行记录" },
      { kind: "step", stepId: null, title: "未关联的 T3 运行记录" },
    ]);
    expect(new Set(snapshot.activities.map((activity) => activity.id)).size).toBe(7);

    yield* store.stepEnded("run-task", "review/draft/attempt/2", "completed", "Accepted");
    yield* store.stepStarted("run-task", "review/draft", "ask");
    expect((yield* detail.snapshot("project", "task")).status).toBe("running");
  }).pipe(Effect.provide(testLayer)),
);

it.effect("projects DAG review-node attempts without inferring execution-step identities", () =>
  Effect.gen(function* () {
    const { detail, store } = yield* setup({
      review: undefined,
      reviews: [
        new SnapshotReview({
          id: "editorial",
          title: "Editorial review",
          stepId: "draft",
          dependsOn: ["draft"],
        }),
        new SnapshotReview({
          id: "approval",
          title: "Final approval",
          stepId: "draft",
          dependsOn: ["editorial"],
        }),
        new SnapshotReview({ title: "Unidentified review", stepId: "publish" }),
      ],
    });
    yield* store.stepStarted("run-task", "review/editorial", "ask");
    yield* store.stepEnded("run-task", "review/editorial", "completed", "Returned for revision");
    yield* store.stepStarted("run-task", "review/editorial/attempt/2", "ask");
    yield* store.stepStarted("run-task", "review/approval", "ask");
    yield* store.stepStarted("run-task", "review/approval/attempt/2", "ask");
    yield* store.stepEnded("run-task", "review/approval/attempt/2", "completed", "Approved");
    yield* store.stepStarted("run-task", "review/draft/attempt/3", "ask");
    yield* store.stepStarted("run-task", "review/publish", "ask");
    yield* store.stepStarted("run-task", "review/editorial/attempt/3", "agent");

    const snapshot = yield* detail.snapshot("project", "task");
    expect(snapshot.status).toBe("awaiting-review");
    expect(snapshot.activities).toMatchObject([
      { kind: "review", stepId: "editorial", title: "Returned for revision" },
      { kind: "review", stepId: "editorial", title: "review/editorial/attempt/2 · running" },
      { kind: "review", stepId: "approval", title: "review/approval · running" },
      { kind: "review", stepId: "approval", title: "Approved" },
      { kind: "review", stepId: null },
      { kind: "review", stepId: null },
      { kind: "step", stepId: null },
    ]);
    yield* store.stepEnded("run-task", "review/editorial/attempt/2", "completed", "Accepted");
    const accepted = yield* detail.snapshot("project", "task");
    expect(accepted.status).toBe("running");
    expect(accepted.activities).toHaveLength(7);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("links current attempt conversations and rejects superseded history cursors", () =>
  Effect.gen(function* () {
    const { detail, store } = yield* setup();
    const scope = {
      projectId: "project",
      taskId: "task",
      kind: "step-thread",
      stepId: "draft",
    } as const;
    const observer = { ...scope, kind: "observer", stepId: null } as const;
    yield* store.stepStarted("run-task", "step/draft", "agent");
    yield* store.stepThread("run-task", "step/draft", "draft-first", null, "turn-first");
    const initial = yield* detail.history("project", scope);
    expect(initial.messages).toMatchObject([
      { id: "project/draft-first", text: "local/draft-first" },
    ]);
    expect(initial.nextCursor).not.toBeNull();

    yield* store.stepStarted("run-task", "step/publish/attempt/2", "agent");
    yield* store.stepThread(
      "run-task",
      "step/publish/attempt/2",
      "publish-current",
      "remote",
      "turn-publish",
    );
    yield* store.stepStarted("run-task", "step/draft/attempt/2", "agent");
    yield* store.stepThread(
      "run-task",
      "step/draft/attempt/2",
      "draft-current",
      "remote",
      "turn-current",
    );

    const current = yield* detail.history("project", scope);
    expect(current.messages).toMatchObject([{ text: "remote/draft-current" }]);
    expect(
      (yield* detail.snapshot("project", "task")).conversations.map(({ scope }) => scope.stepId),
    ).toEqual([null, "draft", "publish"]);
    const stale = yield* detail.history("project", scope, initial.nextCursor!).pipe(Effect.flip);
    expect(stale.status).toBe(404);

    const draftPage = yield* detail.history("project", observer);
    expect(draftPage.messages).toMatchObject([{ text: "remote/draft-current" }]);
    const draftEnd = yield* detail.history("project", observer, draftPage.nextCursor!);
    const publishPage = yield* detail.history("project", observer, draftEnd.nextCursor!);
    expect(publishPage.messages).toMatchObject([{ text: "remote/publish-current" }]);

    yield* store.stepStarted("run-task", "step/draft/attempt/3", "agent");
    expect(
      (yield* detail.snapshot("project", "task")).conversations.map(({ scope }) => scope.stepId),
    ).toEqual([null, "publish"]);
    expect(yield* detail.history("project", scope)).toEqual({ messages: [], nextCursor: null });
    expect((yield* detail.history("project", observer)).messages).toMatchObject([
      { text: "remote/publish-current" },
    ]);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("orders valid attempts numerically and blocks only on current upstream failures", () =>
  Effect.gen(function* () {
    const { detail, store } = yield* setup();
    yield* store.stepStarted("run-task", "step/draft", "agent");
    yield* store.stepEnded("run-task", "step/draft", "failed", null);
    yield* store.stepStarted("run-task", "step/draft/attempt/10", "agent");
    yield* store.stepEnded("run-task", "step/draft/attempt/10", "failed", null);
    yield* store.stepStarted("run-task", "step/draft/attempt/2", "agent");
    yield* store.stepEnded("run-task", "step/draft/attempt/2", "completed", null);
    for (const suffix of ["1", "0", "02", "20/extra", "9007199254740992", "999\n"]) {
      const name = `step/draft/attempt/${suffix}`;
      yield* store.stepStarted("run-task", name, "agent");
      yield* store.stepEnded("run-task", name, "completed", null);
    }
    yield* store.stepStarted("run-task", "step/draft/attempt/1000", "ask");
    const failed = yield* detail.snapshot("project", "task");
    expect(failed.graph.steps).toMatchObject([
      { id: "draft", status: "failed" },
      { id: "publish", status: "blocked" },
    ]);
    expect(failed.activities.filter((activity) => activity.stepId !== null)).toHaveLength(3);
    expect(failed.activities).toContainEqual(expect.objectContaining({ stepId: null }));

    yield* store.stepStarted("run-task", "step/draft/attempt/11", "agent");
    yield* store.stepEnded("run-task", "step/draft/attempt/11", "completed", null);
    const recovered = yield* detail.snapshot("project", "task");
    expect(recovered.graph.steps).toMatchObject([
      { id: "draft", status: "done" },
      { id: "publish", status: "pending" },
    ]);
    expect(recovered.completedSteps).toBe(1);
    expect(recovered.activities.filter((activity) => activity.stepId !== null)).toHaveLength(4);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("reads native runtime-project threads while authorizing the business project", () =>
  Effect.gen(function* () {
    const { detail, store } = yield* setup({ runtimeProjectId: "native-project" });
    yield* store.stepStarted("run-task", "step/draft", "agent");
    yield* store.stepThread("run-task", "step/draft", "draft-current", null, "turn-current");
    const scope = {
      projectId: "project",
      taskId: "task",
      kind: "step-thread",
      stepId: "draft",
    } as const;
    const observer = { ...scope, kind: "observer", stepId: null } as const;

    expect((yield* detail.history("project", scope)).messages).toMatchObject([
      { id: "native-project/draft-current" },
    ]);
    expect((yield* detail.history("project", observer)).messages).toMatchObject([
      { id: "native-project/draft-current" },
    ]);
    expect(
      (yield* detail.snapshot("project", "task")).conversations.map(({ scope }) => scope.projectId),
    ).toEqual(["project", "project"]);

    const wrongRoute = yield* detail
      .history("native-project", { ...scope, projectId: "native-project" })
      .pipe(Effect.flip);
    expect(wrongRoute.status).toBe(404);
    const wrongScope = yield* detail
      .history("project", { ...observer, projectId: "native-project" })
      .pipe(Effect.flip);
    expect(wrongScope.status).toBe(404);
  }).pipe(Effect.provide(testLayer)),
);
