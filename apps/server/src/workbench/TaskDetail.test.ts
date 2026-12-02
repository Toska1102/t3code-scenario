import { SnapshotReview, SnapshotStep } from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import type { WorkbenchTask } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { createWorkbenchReviewMemoryStore } from "../../../../packages/workbench-core/src/tasks/workbenchReviewMemoryStore.ts";
import { createWorkbenchReviewService } from "../../../../packages/workbench-core/src/tasks/workbenchReviewService.ts";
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
import * as WorkbenchRuntimeReviews from "./WorkbenchRuntimeReviews.ts";

const testLayer = Layer.mergeAll(
  NodeSqliteClient.layer({ filename: ":memory:" }),
  NodeCrypto.layer,
).pipe(Layer.provideMerge(NodeServices.layer));

const setup = (
  snapshot: Partial<WorkbenchTask["snapshot"]> = {},
  launched = true,
  activity?: TaskDetailThreads.TaskDetailThreads["Service"]["activity"],
) =>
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
    const reviews = createWorkbenchReviewService({ store: createWorkbenchReviewMemoryStore() });
    const detail = yield* TaskDetail.TaskDetail.pipe(
      Effect.provide(TaskDetail.layer),
      Effect.provideService(DispatchStore.WorkbenchDispatchStore, dispatch),
      Effect.provideService(
        WorkbenchRuntimeReviews.WorkbenchRuntimeReviews,
        WorkbenchRuntimeReviews.make(reviews, dispatch.unsettled),
      ),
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
          ...(activity && { activity }),
          changes: Stream.empty,
        }),
      ),
    );
    return { detail, store, dispatch, reviews };
  });

it.effect("keeps T3 and AgentTrail evidence with the exact manual attempt across rework", () =>
  Effect.gen(function* () {
    const time = "2026-11-29T00:00:00Z";
    let disconnected = false;
    const { detail, store } = yield* setup({}, true, ({ turnId, stepId }) =>
      Effect.succeed({
        native: [
          {
            id: `tool-${turnId}`,
            kind: "step",
            title: `T3 ${turnId}`,
            time,
            actor: "Pi",
            stepId,
            active: true,
          },
        ],
        external: disconnected
          ? { status: "not_connected", activities: [] }
          : {
              status: "linked",
              activities: [
                {
                  id: `agenttrail/${turnId}`,
                  kind: "agenttrail",
                  title: "AgentTrail command",
                  time,
                  actor: "Pi",
                  stepId,
                },
              ],
            },
        waitReason: "tool",
        currentAction: "Waiting for tool",
      }),
    );
    yield* store.stepStarted("run-task", "step/draft", "agent");
    yield* store.stepThread("run-task", "step/draft", "shared-thread", null, "original");
    yield* store.stepEnded("run-task", "step/draft", "completed", "Initial output");
    yield* store.stepStarted("run-task", "step/draft/attempt/2", "agent");
    yield* store.stepThread(
      "run-task",
      "step/draft/attempt/2",
      "shared-thread",
      null,
      "replacement",
    );
    const snapshot = yield* detail.snapshot("project", "task");
    const draft = snapshot.attemptEvidence?.filter((entry) => entry.stepId === "draft");
    expect(draft).toMatchObject([
      {
        attempt: 1,
        agentTrail: { available: true },
        lastActivityAt: time,
        activities: [
          { attempt: 1, actor: "T3" },
          { attempt: 1, id: "tool-original", active: false },
          { attempt: 1, id: "agenttrail/original", kind: "agenttrail" },
        ],
      },
      {
        attempt: 2,
        agentTrail: { available: true },
        waitReason: "tool",
        currentAction: "Waiting for tool",
        lastActivityAt: time,
        activities: [
          { attempt: 2, actor: "T3" },
          { attempt: 2, id: "tool-replacement" },
          { attempt: 2, id: "agenttrail/replacement", kind: "agenttrail" },
        ],
      },
    ]);
    expect(draft?.[0]?.waitReason).toBeUndefined();
    expect(snapshot.stepAgentTrail?.draft).toEqual({ attempt: 2, status: draft?.[1]?.agentTrail });
    expect(snapshot.attemptEvidence?.find((entry) => entry.stepId === "publish")).toMatchObject({
      waitReason: "dependency",
      lastActivityAt: "",
      activities: [],
    });
    disconnected = true;
    const disconnectedSnapshot = yield* detail.snapshot("project", "task");
    expect(disconnectedSnapshot.stepAgentTrail?.draft?.status).toMatchObject({
      reasonCode: "not_connected",
    });
    yield* store.stepThread("run-task", "step/draft/attempt/2", "shared-thread", null, "original");
    const ambiguous = yield* detail.snapshot("project", "task");
    expect(
      ambiguous.attemptEvidence?.find((entry) => entry.stepId === "draft" && entry.attempt === 2),
    ).toMatchObject({
      waitReason: "unknown",
      agentTrail: { available: false, reasonCode: "unlinked" },
      activities: [{ actor: "T3" }],
    });
  }).pipe(Effect.provide(testLayer)),
);

it.effect("projects pending rework attempts before their replacement journal entries exist", () =>
  Effect.gen(function* () {
    const { detail, store, reviews } = yield* setup({
      review: undefined,
      steps: [
        new SnapshotStep({
          id: "draft",
          name: "Draft",
          agentInstanceId: "pi",
          model: "test",
          brief: "Write",
        }),
        new SnapshotStep({
          id: "publish",
          name: "Publish",
          agentInstanceId: "pi",
          model: "test",
          brief: "Publish",
          dependsOn: ["draft"],
        }),
        new SnapshotStep({
          id: "independent",
          name: "Independent",
          agentInstanceId: "pi",
          model: "test",
          brief: "Other",
        }),
      ],
      reviews: [new SnapshotReview({ id: "approval", stepId: "publish", title: "Approval" })],
    });
    reviews.createTask({
      taskId: "task",
      steps: [
        { stepId: "draft", dependsOn: [], executor: "Draft" },
        { stepId: "publish", dependsOn: ["draft"], executor: "Publish" },
        { stepId: "independent", dependsOn: [], executor: "Independent" },
        {
          stepId: "approval",
          dependsOn: ["publish"],
          executor: "Approval",
          reviewerId: "private-reviewer",
        },
      ],
    });
    for (const stepId of ["draft", "publish", "independent"]) {
      yield* store.stepStarted("run-task", `step/${stepId}`, "agent");
      yield* store.stepEnded("run-task", `step/${stepId}`, "completed", "Original output");
      reviews.completeStep({ taskId: "task", stepId });
    }
    yield* store.stepStarted("run-task", "review/approval", "ask");
    reviews.decideReview(
      {
        taskId: "task",
        stepId: "approval",
        attempt: 1,
        decision: "return",
        returnToStepId: "draft",
        reason: "Revise",
      },
      { actorId: "private-deputy" },
    );
    yield* store.stepEnded("run-task", "review/approval", "completed", "Returned for revision");
    const pending = yield* detail.snapshot("project", "task");
    expect(pending.graph.steps).toMatchObject([
      { id: "draft", status: "pending" },
      { id: "publish", status: "pending" },
      { id: "independent", status: "done" },
      { id: "approval", status: "pending" },
    ]);
    expect(pending.completedSteps).toBe(1);
    yield* store.stepStarted("run-task", "step/draft/attempt/2", "agent");
    const running = yield* detail.snapshot("project", "task");
    expect(running.graph.steps).toMatchObject([
      { id: "draft", status: "running" },
      { id: "publish", status: "pending" },
      { id: "independent", status: "done" },
      { id: "approval", status: "pending" },
    ]);
    expect(running.completedSteps).toBe(1);
    expect(running.activities).toHaveLength(7);
    expect(running.activities).toContainEqual(
      expect.objectContaining({ title: "Returned for revision", stepId: "approval" }),
    );
    yield* store.stepEnded("run-task", "step/draft/attempt/2", "failed", null);
    const failed = yield* detail.snapshot("project", "task");
    expect(failed.status).toBe("failed");
    expect(failed.graph.steps).toMatchObject([
      { id: "draft", status: "failed" },
      { id: "publish", status: "blocked" },
      { id: "independent", status: "done" },
      { id: "approval", status: "blocked" },
    ]);
    expect(failed.completedSteps).toBe(1);
    yield* store.stepStarted("run-task", "step/draft/attempt/2", "agent");
    expect((yield* detail.snapshot("project", "task")).graph.steps).toMatchObject([
      { id: "draft", status: "running" },
      { id: "publish", status: "pending" },
      { id: "independent", status: "done" },
      { id: "approval", status: "pending" },
    ]);
    for (const stepId of ["draft", "publish"]) {
      if (stepId === "publish")
        yield* store.stepStarted("run-task", `step/${stepId}/attempt/2`, "agent");
      yield* store.stepEnded("run-task", `step/${stepId}/attempt/2`, "completed", "Revised output");
      reviews.completeStep({ taskId: "task", stepId, attempt: 2 });
    }
    yield* store.stepStarted("run-task", "review/approval/attempt/2", "ask");
    const awaiting = yield* detail.snapshot("project", "task");
    expect(awaiting.completedSteps).toBe(3);
    expect(awaiting.status).toBe("awaiting-review");
    reviews.decideReview(
      { taskId: "task", stepId: "approval", attempt: 2, decision: "approve" },
      { actorId: "private-deputy" },
    );
    expect((yield* detail.snapshot("project", "task")).graph.steps).toContainEqual(
      expect.objectContaining({ id: "approval", attempt: 2, status: "done" }),
    );
    yield* store.stepEnded("run-task", "review/approval/attempt/2", "completed", "Approved");
    const approved = yield* detail.snapshot("project", "task");
    expect(approved.completedSteps).toBe(4);
    expect(approved.totalSteps).toBe(4);
    expect(approved.status).toBe("running");
    expect(approved.activities).toContainEqual(
      expect.objectContaining({ title: "Returned for revision", stepId: "approval" }),
    );
  }).pipe(Effect.provide(testLayer)),
);

it.effect("includes a distinct review gate and its dependencies in the selectable graph", () =>
  Effect.gen(function* () {
    const { detail, store } = yield* setup({
      review: undefined,
      steps: [
        new SnapshotStep({
          id: "draft",
          name: "Draft",
          agentInstanceId: "pi",
          model: "test",
          brief: "Write",
        }),
        new SnapshotStep({
          id: "publish",
          name: "Publish",
          agentInstanceId: "pi",
          model: "test",
          brief: "Publish",
          dependsOn: ["editorial"],
        }),
      ],
      reviews: [
        new SnapshotReview({
          id: "editorial",
          title: "Editorial review",
          stepId: "draft",
          dependsOn: ["draft"],
          reviewerId: "private-reviewer",
          ownerNodeId: "private-person-node",
        }),
      ],
    });
    const pending = yield* detail.snapshot("project", "task");
    expect(pending.graph.steps).toContainEqual(
      expect.objectContaining({ id: "editorial", title: "Editorial review", status: "pending" }),
    );
    expect(pending.graph.edges).toEqual([
      { from: "editorial", to: "publish" },
      { from: "draft", to: "editorial" },
    ]);
    yield* store.stepStarted("run-task", "step/draft", "agent");
    yield* store.stepEnded("run-task", "step/draft", "failed", null);
    expect((yield* detail.snapshot("project", "task")).graph.steps).toMatchObject([
      { id: "draft", status: "failed" },
      { id: "publish", status: "blocked" },
      { id: "editorial", status: "blocked" },
    ]);
    yield* store.stepStarted("run-task", "step/draft/attempt/2", "agent");
    expect((yield* detail.snapshot("project", "task")).graph.steps).toMatchObject([
      { id: "draft", status: "running" },
      { id: "publish", status: "pending" },
      { id: "editorial", status: "pending" },
    ]);
    yield* store.stepEnded("run-task", "step/draft/attempt/2", "completed", "Draft output");
    yield* store.stepStarted("run-task", "review/editorial", "ask");
    const waiting = yield* detail.snapshot("project", "task");
    expect(waiting.graph.steps).toContainEqual(
      expect.objectContaining({ id: "editorial", status: "waiting-review" }),
    );
    expect(waiting.status).toBe("awaiting-review");
    expect(waiting.totalSteps).toBe(3);
    expect(waiting.completedSteps).toBe(1);
    expect(waiting.activities).toContainEqual(
      expect.objectContaining({ kind: "review", stepId: "editorial" }),
    );
    expect(JSON.stringify(waiting)).not.toContain("private-");
    yield* store.stepEnded("run-task", "review/editorial", "completed", "Approved");
    const approved = yield* detail.snapshot("project", "task");
    expect(approved.graph.steps).toContainEqual(
      expect.objectContaining({ id: "editorial", status: "done" }),
    );
    expect(approved.completedSteps).toBe(2);
  }).pipe(Effect.provide(testLayer)),
);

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
      graph: {
        steps: [
          expect.objectContaining({ status: "running" }),
          expect.anything(),
          expect.objectContaining({ id: "review/draft", status: "pending" }),
        ],
      },
    });
    yield* store.runEnded("run-task", "completed", null, null);
    expect(yield* Queue.take(updates)).toBe("resync");
    expect(yield* detail.snapshot("project", "task")).toMatchObject({ status: "pending-delivery" });
    yield* dispatch.settle("task", {
      kind: "completed",
      result: new ExecutorOutcome({ summary: "Draft", text: "Saved result" }),
    });
    expect(yield* Queue.take(updates)).toBe("resync");
    const final = yield* detail.snapshot("project", "task");
    expect(final).toMatchObject({ status: "done" });
    // The trail composes persisted plan, dispatch and delivery facts from existing records.
    expect(final.activities).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "plan",
          title: expect.stringContaining("workflow@1"),
          stepId: null,
        }),
        expect.objectContaining({ kind: "dispatch", stepId: null }),
        expect.objectContaining({
          kind: "delivery",
          title: expect.stringContaining("result/task"),
          stepId: null,
        }),
      ]),
    );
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
      { id: "review/draft", status: "pending" },
    ]);
    expect(snapshot.completedSteps).toBe(1);

    yield* store.stepEnded("run-task", "step/draft/attempt/2", "failed", null);
    const failed = yield* detail.snapshot("project", "task");
    expect(failed.graph.steps).toMatchObject([
      { id: "draft", status: "failed" },
      { id: "publish", status: "done" },
      { id: "review/draft", status: "blocked" },
    ]);
    expect(failed.completedSteps).toBe(1);

    yield* store.stepStarted("run-task", "step/publish/attempt/2", "agent");
    expect((yield* detail.snapshot("project", "task")).graph.steps).toMatchObject([
      { id: "draft", status: "failed" },
      { id: "publish", status: "running" },
      { id: "review/draft", status: "blocked" },
    ]);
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
      { kind: "plan" },
      { kind: "dispatch" },
      { kind: "step", stepId: "draft", title: "Original draft" },
      { kind: "review", stepId: "review/draft", title: "Returned for revision" },
      { kind: "step", stepId: "draft", title: "Revised draft" },
      { kind: "review", stepId: "review/draft", title: "review/draft/attempt/2 · running" },
      { kind: "review", stepId: null, title: "未关联的 T3 运行记录" },
      { kind: "step", stepId: null, title: "未关联的 T3 运行记录" },
      { kind: "step", stepId: null, title: "未关联的 T3 运行记录" },
    ]);
    expect(new Set(snapshot.activities.map((activity) => activity.id)).size).toBe(9);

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
    expect(
      snapshot.attemptEvidence?.find(
        (entry) => entry.stepId === "editorial" && entry.attempt === 2,
      ),
    ).toMatchObject({ waitReason: "approval" });
    expect(snapshot.activities).toMatchObject([
      { kind: "plan" },
      { kind: "dispatch" },
      { kind: "review", stepId: "editorial", title: "Returned for revision" },
      { kind: "review", stepId: "editorial", title: "review/editorial/attempt/2 · running" },
      { kind: "review", stepId: "approval", title: "review/approval · running" },
      { kind: "review", stepId: "approval", title: "Approved" },
      { kind: "review", stepId: null },
      { kind: "review", stepId: "review/publish" },
      { kind: "step", stepId: null },
    ]);
    yield* store.stepEnded("run-task", "review/editorial/attempt/2", "completed", "Accepted");
    const accepted = yield* detail.snapshot("project", "task");
    expect(accepted.status).toBe("awaiting-review");
    expect(accepted.activities).toHaveLength(9);
    yield* store.stepEnded("run-task", "review/publish", "completed", "Accepted");
    expect((yield* detail.snapshot("project", "task")).status).toBe("running");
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
    const firstAttempt = { ...scope, attempt: 1 };
    const recorded = yield* detail.history("project", firstAttempt);
    expect(recorded.messages).toMatchObject([{ text: "local/draft-first" }]);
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
    const { detail, store } = yield* setup({
      review: new SnapshotReview({ stepId: "publish", title: "Review publish" }),
    });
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
      { id: "review/publish", status: "blocked" },
    ]);
    expect(failed.activities.filter((activity) => activity.stepId !== null)).toHaveLength(3);
    expect(failed.activities).toContainEqual(expect.objectContaining({ stepId: null }));

    yield* store.stepStarted("run-task", "step/draft/attempt/11", "agent");
    yield* store.stepEnded("run-task", "step/draft/attempt/11", "completed", null);
    const recovered = yield* detail.snapshot("project", "task");
    expect(recovered.graph.steps).toMatchObject([
      { id: "draft", status: "done" },
      { id: "publish", status: "pending" },
      { id: "review/publish", status: "pending" },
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
