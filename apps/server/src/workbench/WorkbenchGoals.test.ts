import * as NodeSqlite from "node:sqlite";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Fiber from "effect/Fiber";
import * as Deferred from "effect/Deferred";
import * as Option from "effect/Option";
import * as Workflows from "../workflows/Workflows.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as SqlClient from "effect/sql/SqlClient";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import {
  expandAssistantCitationsForProvider,
  serializeAssistantCitation,
} from "@t3tools/shared/assistantCitations";

import { checkOutput } from "../orchestration-v2/runOutput.ts";
import { WorkflowAgentError, WorkflowAgents } from "../workflows/WorkflowAgents.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { WorkbenchGoals, layer } from "./WorkbenchGoals.ts";
import * as GoalExecution from "./WorkbenchGoalExecution.ts";
import * as GoalStepDetails from "./GoalStepDetails.ts";
import * as TaskDetailThreads from "./TaskDetailThreads.ts";
import * as WorkflowEngine from "../workflows/WorkflowEngine.ts";
import * as WorkflowForge from "../workflows/WorkflowForge.ts";
import { workflow } from "../workflows/workflow.ts";
import * as Schema from "effect/Schema";
import { makeWorkbenchGoalExecutor, guardGoalStarts } from "../workflows/workbenchGoalExecutor.ts";
import WorkflowsMigration from "../persistence/Migrations/110_Workflows.ts";
import WorkflowSkippedRunsMigration from "../persistence/Migrations/113_WorkflowSkippedRuns.ts";
import WorkflowRunTagsMigration from "../persistence/Migrations/115_WorkflowRunTags.ts";
import WorkflowMailSenderMigration from "../persistence/Migrations/117_WorkflowMailSender.ts";
import WorkflowPoolsMigration from "../persistence/Migrations/118_WorkflowPools.ts";
import {
  EnvironmentId,
  GOAL_EXECUTOR_NAME,
  MessageId,
  ProjectId,
  ThreadId,
  WorkbenchGoalRunPayload,
  type WorkbenchGoalDetail,
  type WorkbenchTaskReviewState,
} from "@t3tools/contracts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as T3AgentDeltaFile from "./t3AgentDeltaFile.ts";
import { GoalProject } from "./goalProjectLocation.ts";
import { ProjectOperationError } from "../project/ProjectService.ts";
import { followupKey, type GoalState } from "@t3tools/workbench-core/goal-persistence";
import { openGoalStore } from "@t3tools/workbench-adapters/sqlite-goals";
import { GoalDatabase, makeGoalDatabase, layerPersistence } from "./workbenchGoalLayers.ts";
import * as Files from "./files/WorkbenchFiles.ts";
import * as WorkflowStore from "../workflows/WorkflowStore.ts";
import { layerTasks } from "./files/bootstrap.ts";
import { WorkbenchDispatchStore } from "./WorkbenchDispatchStore.ts";
import { WorkbenchTaskNotFound } from "./WorkbenchSchema.ts";
import { ProjectRepository } from "@t3tools/workbench-core";
import { createWorkbenchReviewSqliteStore } from "@t3tools/workbench-adapters/sqlite/workbenchReviewSqliteStore";
import { createWorkbenchReviewService } from "@t3tools/workbench-core/tasks/workbenchReviewService";
import { makeReviewOperations } from "./WorkbenchRuntimeReviews.ts";
import * as LocalWorkbenchUser from "./LocalWorkbenchUser.ts";

const node = (id: string, parentIds: string[]) => ({
  id,
  parentIds,
  name: id,
  type: "role",
  responsibility: `Work as ${id}`,
  assignee: { kind: "agent", instanceId: "provider-1" },
  prompt: "",
  tools: null,
  tokenLimit: null,
  models: ["model-1"],
  reviewRules: [],
});

const database = (filename = ":memory:") => {
  const db = new NodeSqlite.DatabaseSync(filename);
  db.exec(`CREATE TABLE workbench_projects (id TEXT PRIMARY KEY, team_id TEXT, work_directory TEXT);
    INSERT INTO workbench_projects VALUES ('project-1','team-1','/tmp/workbench-goal-fixture');
    CREATE TABLE workbench_organization_revisions (team_id TEXT, revision INTEGER, snapshot TEXT);`);
  db.prepare("INSERT INTO workbench_organization_revisions VALUES (?, ?, ?)").run(
    "team-1",
    1,
    JSON.stringify({
      organization: {
        rootNodeId: "root",
        nodes: [node("root", []), node("research", ["root"]), node("draft", ["root"])],
      },
    }),
  );
  return db;
};

const providerSnapshots = [
  {
    instanceId: "provider-1",
    driver: "codex",
    enabled: true,
    installed: true,
    auth: { status: "authenticated" },
    status: "ready",
    availability: "available",
    models: [
      { slug: "model-1", name: "Model 1", isDefault: true, isCustom: false, capabilities: null },
      { slug: "model-2", name: "Model 2", isDefault: true, isCustom: false, capabilities: null },
    ],
  } as never,
];
const providers = Layer.mock(ProviderRegistry)({
  getProviders: Effect.succeed(providerSnapshots),
});
const agentPreferences = Layer.mergeAll(
  ServerSettings.layerTest(),
  Layer.unwrap(
    Effect.map(ServerConfig.ServerConfig, (config) => T3AgentDeltaFile.layer(config.stateDir)),
  ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-goal-preferences-" }))),
);

const plannedStep = (id: string, dependsOn: string[] = []) => ({
  id,
  nodeId: id,
  input: `Work on ${id}`,
  dependsOn,
  expectedOutput: `${id} output`,
  taskType: id,
});

const scriptedAgents = (
  respond: (input: Parameters<WorkflowAgents["Service"]["start"]>[0]) => Effect.Effect<unknown>,
) => {
  const calls: Array<Parameters<WorkflowAgents["Service"]["start"]>[0]> = [];
  const inputs = new Map<string, Parameters<WorkflowAgents["Service"]["start"]>[0]>();
  const service = WorkflowAgents.of({
    start: (input) =>
      Effect.sync(() => {
        calls.push(input);
        inputs.set(input.key, input);
        return { threadId: input.thread ?? `thread-${input.origin.step}`, turnId: input.key };
      }),
    result: (turn) =>
      respond(inputs.get(turn.turnId)!).pipe(
        Effect.map((output) => ({
          ending: output === null ? ("failed" as const) : ("completed" as const),
          detail: "",
          reply: "",
          ...(output === null
            ? {}
            : {
                providerStartedAt: DateTime.makeUnsafe("2026-12-03T00:00:00.000Z"),
                output: (typeof output === "string" && inputIsLeaf(inputs.get(turn.turnId)!)
                  ? { needsInput: false, text: output }
                  : output) as import("effect/Schema").Json,
              }),
        })),
      ),
    interrupt: () => Effect.succeed("ended" as const),
  });
  return { calls, inputs, service };
};

it.effect("answers a self-contained calculation without dispatch or formal delivery", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const db = yield* Effect.acquireRelease(
        Effect.sync(() => database()),
        (db) => Effect.sync(() => db.close()),
      );
      const agents = scriptedAgents(() =>
        Effect.succeed({
          message: "Please clarify the requested work.",
          needsInput: true,
          steps: [],
        }),
      );
      yield* withGoals(
        db,
        agents.service,
        Effect.gen(function* () {
          const goals = yield* WorkbenchGoals;
          const input = { goal: "What is 19 + 23?", requestId: "calculation" };
          const { taskId } = yield* goals.submit("project-1", "admin", input);
          yield* goals.awaitIdle(taskId);
          expect(yield* goals.get("project-1", taskId)).toMatchObject({
            status: "completed",
            steps: [],
            result: null,
            conversation: [{ role: "user" }, { role: "assistant", text: "42" }],
          });
          expect(yield* goals.submit("project-1", "admin", input)).toEqual({ taskId });
          expect(agents.calls).toEqual([]);

          const unclear = yield* goals.submit("project-1", "admin", {
            goal: "Can you calculate it?",
            requestId: "ambiguous-calculation",
          });
          yield* goals.awaitIdle(unclear.taskId);
          db.prepare("INSERT INTO workbench_organization_revisions VALUES (?, ?, ?)").run(
            "team-1",
            2,
            JSON.stringify({
              organization: {
                rootNodeId: "root",
                nodes: [
                  node("root", []),
                  {
                    ...node("draft", ["root"]),
                    reviewRules: [
                      { id: "accept", taskType: "*", reviewerNodeId: "reviewer", required: true },
                    ],
                  },
                  {
                    ...node("reviewer", ["root"]),
                    assignee: { kind: "person", personId: "owner" },
                  },
                ],
              },
            }),
          );
          const reviewed = yield* goals.submit("project-1", "admin", {
            ...input,
            requestId: "reviewed-calculation",
            reviewRequirements: {
              teamId: "team-1",
              rules: [{ ownerNodeId: "draft", ruleId: "accept" }],
            },
          });
          yield* goals.awaitIdle(reviewed.taskId);
          expect((yield* goals.get("project-1", reviewed.taskId)).status).toBe("waiting_input");
          expect(agents.calls.map((call) => call.origin.step)).toEqual(["plan", "plan"]);
        }),
      );
    }),
  ),
);

it.effect("rebuilds a completed follow-up from durable facts when its thread cannot continue", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const db = yield* Effect.acquireRelease(
        Effect.sync(() => database()),
        (db) => Effect.sync(() => db.close()),
      );
      const agents = scriptedAgents((input) =>
        Effect.succeed(
          input.origin.step === "plan"
            ? { message: "Draft", needsInput: false, steps: [plannedStep("draft")] }
            : input.origin.step === "synthesis"
              ? "Formal finding: 17 cases"
              : input.origin.step === "message"
                ? "The finding was 17 cases."
                : "Draft evidence",
        ),
      );
      let oldThreadUnavailable = false;
      yield* withGoals(
        db,
        {
          ...agents.service,
          start: (input) =>
            oldThreadUnavailable && input.thread === "thread-plan"
              ? Effect.fail(
                  new WorkflowAgentError({
                    reason: "Old session unavailable",
                    code: "session_unavailable",
                  }),
                )
              : agents.service.start(input),
        },
        Effect.gen(function* () {
          const goals = yield* WorkbenchGoals;
          const { taskId } = yield* goals.submit("project-1", "admin", {
            goal: "Write a report",
            requestId: "cold-followup",
          });
          yield* goals.awaitIdle(taskId);
          const formal = (yield* goals.get("project-1", taskId)).result;
          expect(formal?.text).toBe("Formal finding: 17 cases");
          oldThreadUnavailable = true;
          yield* goals.message("project-1", taskId, "admin", {
            requestId: "cold-question",
            text: "How many cases?",
          });
          yield* goals.awaitIdle(taskId);
          const snapshot = yield* goals.get("project-1", taskId);
          expect(snapshot.replyPending).toBeUndefined();
          expect(snapshot).toMatchObject({
            status: "completed",
            result: formal,
            conversation: expect.arrayContaining([
              expect.objectContaining({ text: "The finding was 17 cases." }),
            ]),
          });
          const reply = agents.calls.find((call) => call.origin.step === "message");
          expect(reply?.thread).toBeUndefined();
          expect(reply?.prompt).toContain("Formal finding: 17 cases");
          expect(reply?.prompt).toContain("How many cases?");
          expect(agents.calls.filter((call) => call.origin.step === "draft")).toHaveLength(1);
          expect(openGoalStore(db).contextReceipts(taskId)).toContainEqual(
            expect.objectContaining({
              stage: "message",
              recovery: "cold_rebuild",
              nativeContext: "unknown",
              usage: { kind: "unknown" },
            }),
          );
        }),
      );
    }),
  ),
);

it.effect("uses the current same-team root model and preserves the delivered work", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const db = yield* Effect.acquireRelease(
        Effect.sync(() => database()),
        (db) => Effect.sync(() => db.close()),
      );
      const agents = scriptedAgents((input) =>
        Effect.succeed(
          input.origin.step === "plan"
            ? { message: "Draft", needsInput: false, steps: [plannedStep("draft")] }
            : `${input.origin.step} output`,
        ),
      );
      yield* withGoals(
        db,
        {
          ...agents.service,
          start: (input) =>
            input.thread && input.model?.model === "model-2"
              ? Effect.fail(
                  new WorkflowAgentError({ reason: "Model changed", code: "session_unavailable" }),
                )
              : agents.service.start(input),
        },
        Effect.gen(function* () {
          const goals = yield* WorkbenchGoals;
          const { taskId } = yield* goals.submit("project-1", "admin", {
            goal: "Write a report",
            requestId: "switch-model",
          });
          yield* goals.awaitIdle(taskId);
          const before = yield* goals.get("project-1", taskId);
          db.prepare("INSERT INTO workbench_organization_revisions VALUES (?, ?, ?)").run(
            "team-1",
            2,
            JSON.stringify({
              organization: {
                rootNodeId: "root",
                nodes: [{ ...node("root", []), models: ["model-2"] }, node("draft", ["root"])],
              },
            }),
          );
          yield* goals.message("project-1", taskId, "admin", {
            requestId: "switch-question",
            text: "Explain the finding",
          });
          yield* goals.awaitIdle(taskId);
          const reply = agents.calls.find((call) => call.origin.step === "message");
          expect(reply).toMatchObject({ model: { model: "model-2" }, thread: undefined });
          expect(reply?.prompt).toContain(before.result!.text);
          expect((yield* goals.get("project-1", taskId)).result).toEqual(before.result);
          expect((yield* goals.pinnedPlan("project-1", taskId)).organizationRevision).toBe(1);
        }),
      );
    }),
  ),
);

it.effect(
  "bounds long follow-up history without dropping the formal result or current question",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const db = yield* Effect.acquireRelease(
          Effect.sync(() => database()),
          (db) => Effect.sync(() => db.close()),
        );
        const agents = scriptedAgents((input) =>
          Effect.succeed(
            input.origin.step === "plan"
              ? { message: "Draft", needsInput: false, steps: [plannedStep("draft")] }
              : input.prompt.endsWith("Explain the first finding")
                ? "long-prior-answer ".repeat(4_000)
                : `${input.origin.step} output`,
          ),
        );
        yield* withGoals(
          db,
          agents.service,
          Effect.gen(function* () {
            const goals = yield* WorkbenchGoals;
            const { taskId } = yield* goals.submit("project-1", "admin", {
              goal: "Write a report",
              requestId: "long-thread",
            });
            yield* goals.awaitIdle(taskId);
            yield* goals.message("project-1", taskId, "admin", {
              requestId: "long-prior",
              text: "Explain the first finding",
            });
            yield* goals.awaitIdle(taskId);
            const question = `Explain this: ${"data ".repeat(12_000)}`;
            yield* goals.message("project-1", taskId, "admin", {
              requestId: "long-current",
              text: question,
            });
            yield* goals.awaitIdle(taskId);
            const reply = agents.calls.at(-1);
            expect(reply).toMatchObject({ thread: "thread-plan", freshContext: true });
            expect(reply?.prompt).toContain(question);
            expect(reply?.prompt).toContain("synthesis output");
            expect(reply?.prompt).not.toContain("long-prior-answer");
            expect(openGoalStore(db).contextReceipts(taskId).at(-1)).toMatchObject({
              stage: "message",
              omitted: [{ source: "conversation_history", reason: "bounded_history" }],
            });
          }),
        );
      }),
    ),
);

it.effect(
  "a standalone goal resumes and delivers after the local user signs both review seats",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const db = yield* Effect.acquireRelease(
          Effect.sync(() => database()),
          (db) => Effect.sync(() => db.close()),
        );
        const localReviewerId = "local-reviewer";
        const rules = [
          { id: "quality", taskType: "*", reviewerNodeId: "editor", required: true },
          { id: "release", taskType: "*", reviewerNodeId: "publisher", required: true },
        ];
        db.prepare("UPDATE workbench_organization_revisions SET snapshot = ?").run(
          JSON.stringify({
            organization: {
              rootNodeId: "root",
              nodes: [
                node("root", []),
                { ...node("research", ["root"]), reviewRules: rules },
                node("draft", ["root"]),
                { ...node("editor", ["root"]), assignee: null },
                {
                  ...node("publisher", ["root"]),
                  assignee: { kind: "person", personId: "old-pairing" },
                },
              ],
            },
          }),
        );
        const agents = scriptedAgents((input) =>
          Effect.succeed(
            input.origin.step === "plan"
              ? {
                  message: "Research then draft",
                  needsInput: false,
                  steps: [plannedStep("research"), plannedStep("draft", ["research"])],
                }
              : `${input.origin.step} output`,
          ),
        );
        const reviews = makeReviewOperations(
          createWorkbenchReviewService({
            store: createWorkbenchReviewSqliteStore(db),
            localReviewerId,
          }),
        );
        const fs = yield* FileSystem.FileSystem;
        const storageRoot = yield* fs.makeTempDirectoryScoped();
        const taskId = yield* withGoals(
          db,
          agents.service,
          Effect.gen(function* () {
            const goals = yield* WorkbenchGoals;
            const { taskId } = yield* goals.submit("project-1", "admin", {
              goal: "Deliver a reviewed report",
              requestId: "local-review-seats",
              reviewRequirements: {
                teamId: "team-1",
                rules: rules.map(({ id }) => ({ ownerNodeId: "research", ruleId: id })),
              },
            });
            yield* goals.awaitIdle(taskId);
            expect(yield* goals.get("project-1", taskId)).toMatchObject({
              status: "waiting_review",
            });
            return taskId;
          }),
          storageRoot,
        ).pipe(Effect.provideService(LocalWorkbenchUser.LocalWorkbenchUser, localReviewerId));
        yield* withGoals(
          db,
          agents.service,
          Effect.gen(function* () {
            const goals = yield* WorkbenchGoals;
            expect(yield* reviews.getTaskSnapshot(taskId, localReviewerId, true)).toMatchObject({
              actionableReviewCount: 2,
              task: {
                reviews: expect.arrayContaining([
                  expect.objectContaining({
                    assignedReviewerId: "old-pairing",
                    effectiveReviewerId: localReviewerId,
                  }),
                ]),
              },
            });
            for (const [ruleId, assignedReviewerId, status] of [
              ["quality", localReviewerId, "waiting_review"],
              ["release", "old-pairing", "completed"],
            ]) {
              const stepId = `review/research/research/${ruleId}`;
              expect(
                yield* reviews.decideReview(
                  {
                    taskId,
                    stepId,
                    attempt: 1,
                    decision: "approve",
                    requestId: `approve-${ruleId}`,
                  },
                  { actorId: localReviewerId },
                ),
              ).toMatchObject({ stepId, assignedReviewerId, decidedByActorId: localReviewerId });
              yield* goals.wakePending;
              yield* goals.awaitIdle(taskId);
              expect(yield* goals.get("project-1", taskId)).toMatchObject({ status });
            }
            expect(yield* goals.get("project-1", taskId)).toMatchObject({
              result: { text: "synthesis output" },
            });
          }),
          storageRoot,
        ).pipe(Effect.provideService(LocalWorkbenchUser.LocalWorkbenchUser, localReviewerId));
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
);

it.live("stops the live turn that consumed a returned output before replacing it (S48/S49)", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const db = yield* Effect.acquireRelease(
        Effect.sync(() => database()),
        (db) => Effect.sync(() => db.close()),
      );
      db.prepare("UPDATE workbench_organization_revisions SET snapshot = ?").run(
        JSON.stringify({
          organization: {
            rootNodeId: "root",
            nodes: [
              node("root", []),
              node("producer", ["root"]),
              {
                ...node("reviewed", ["root"]),
                reviewRules: [
                  { id: "quality", taskType: "*", reviewerNodeId: "reviewer", required: true },
                ],
              },
              {
                ...node("reviewer", ["root"]),
                assignee: { kind: "person", personId: "reviewer-1" },
              },
              node("middle", ["root"]),
              node("consumer", ["root"]),
            ],
          },
        }),
      );
      const consumerStarted = Deferred.makeUnsafe<void>();
      const releaseConsumer = Deferred.makeUnsafe<void>();
      const stopInterrupted = Deferred.makeUnsafe<void>();
      const interrupts: Array<Parameters<WorkflowAgents["Service"]["interrupt"]>[0]> = [];
      const inputs = new Map<string, Parameters<WorkflowAgents["Service"]["start"]>[0]>();
      const runIndex = new Map<string, number>();
      const runs = new Map<string, number>();
      const events: string[] = [];
      const agents = WorkflowAgents.of({
        start: (input) =>
          Effect.sync(() => {
            inputs.set(input.key, input);
            const index = (runs.get(input.origin.step) ?? 0) + 1;
            runs.set(input.origin.step, index);
            runIndex.set(input.key, index);
            events.push(`start:${input.origin.step}`);
            return { threadId: input.thread ?? `thread-${input.origin.step}`, turnId: input.key };
          }),
        result: (turn) =>
          Effect.gen(function* () {
            const input = inputs.get(turn.turnId)!;
            if (input.origin.step === "plan")
              return {
                ending: "completed" as const,
                detail: "",
                reply: "",
                output: {
                  message: "Producer, review, middle and consume",
                  needsInput: false,
                  steps: [
                    plannedStep("producer"),
                    plannedStep("reviewed", ["producer"]),
                    plannedStep("middle", ["producer"]),
                    plannedStep("consumer", ["middle"]),
                  ],
                },
              };
            if (input.origin.step === "consumer") {
              // `result` is read only after the attempt's turn is registered, so signalling
              // here means the executor can already find and stop this exact turn.
              yield* Deferred.succeed(consumerStarted, undefined);
              yield* Deferred.await(releaseConsumer);
            }
            return {
              ending: "completed" as const,
              detail: "",
              reply: "",
              output: {
                needsInput: false,
                text: `${input.origin.step} output #${runIndex.get(turn.turnId) ?? 1}`,
              },
            };
          }),
        interrupt: (target) =>
          Effect.gen(function* () {
            interrupts.push(target);
            events.push(`interrupt:${target.threadId}`);
            yield* Deferred.succeed(stopInterrupted, undefined);
            yield* Deferred.succeed(releaseConsumer, undefined);
            return "stopped" as const;
          }),
      });
      yield* withGoals(
        db,
        agents,
        Effect.gen(function* () {
          const goals = yield* WorkbenchGoals;
          const reviews = makeReviewOperations(
            createWorkbenchReviewService({ store: createWorkbenchReviewSqliteStore(db) }),
            {
              stopAfterReturn: (taskId, superseded) =>
                goals.stopAfterReturn(taskId, superseded).pipe(Effect.ignore),
            },
          );
          const { taskId } = yield* goals.submit("project-1", "admin", {
            goal: "Reviewed goal with a live consumer",
            requestId: "in-flight-return",
            reviewRequirements: {
              teamId: "team-1",
              rules: [{ ownerNodeId: "reviewed", ruleId: "quality" }],
            },
          });
          // `consumer` is in a later layer than `reviewed`, so the gate is already open here.
          yield* Deferred.await(consumerStarted);
          expect(interrupts).toHaveLength(0);
          const [gate] = yield* reviews.listOpenReviews("reviewer-1");
          if (!gate) return yield* Effect.die("The review gate never opened.");

          yield* reviews.decideReview(
            {
              taskId,
              stepId: gate.stepId,
              attempt: gate.attempt,
              decision: "return",
              reason: "The producer output needs rework",
              returnToStepId: "producer",
              requestId: "in-flight-return-decide",
            },
            { actorId: "reviewer-1" },
          );
          // The receipt returns before the stop runs; the running turn is stopped on its own.
          yield* Deferred.await(stopInterrupted);
          expect(interrupts).toHaveLength(1);
          expect(interrupts[0]!.threadId).toBe("thread-consumer");

          yield* goals.awaitIdle(taskId);
          // The replacement starts only after the stopped turn is interrupted.
          const interruptedAt = events.indexOf("interrupt:thread-consumer");
          expect(interruptedAt).toBeGreaterThanOrEqual(0);
          expect(events.lastIndexOf("start:consumer")).toBeGreaterThan(interruptedAt);
          // It read the new upstream output of the rerun, not the returned one.
          const consumerRuns = [...inputs.values()].filter(
            (input) => input.origin.step === "consumer",
          );
          expect(consumerRuns).toHaveLength(2);
          expect(consumerRuns[1]!.prompt).toContain("middle output #2");
          expect(consumerRuns[1]!.prompt).not.toContain("middle output #1");
        }),
        undefined,
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

it.effect.each([false, true])(
  "fences a superseded provider launch during review return (start failure: %s)",
  (failLaunch) =>
    Effect.scoped(
      Effect.gen(function* () {
        const db = yield* Effect.acquireRelease(
          Effect.sync(() => database()),
          (db) => Effect.sync(() => db.close()),
        );
        db.prepare("UPDATE workbench_organization_revisions SET snapshot = ?").run(
          JSON.stringify({
            organization: {
              rootNodeId: "root",
              nodes: [
                node("root", []),
                node("producer", ["root"]),
                {
                  ...node("reviewed", ["root"]),
                  reviewRules: [
                    { id: "quality", taskType: "*", reviewerNodeId: "reviewer", required: true },
                  ],
                },
                {
                  ...node("reviewer", ["root"]),
                  assignee: { kind: "person", personId: "reviewer-1" },
                },
                node("middle", ["root"]),
                node("consumer", ["root"]),
              ],
            },
          }),
        );
        const launchReached = Deferred.makeUnsafe<void>();
        const launchRelease = Deferred.makeUnsafe<void>();
        const releaseConsumer = Deferred.makeUnsafe<void>();
        const interrupts: Array<Parameters<WorkflowAgents["Service"]["interrupt"]>[0]> = [];
        const inputs = new Map<string, Parameters<WorkflowAgents["Service"]["start"]>[0]>();
        const runIndex = new Map<string, number>();
        const runs = new Map<string, number>();
        const events: string[] = [];
        const agents = WorkflowAgents.of({
          start: (input) =>
            Effect.gen(function* () {
              inputs.set(input.key, input);
              const index = (runs.get(input.origin.step) ?? 0) + 1;
              runs.set(input.origin.step, index);
              runIndex.set(input.key, index);
              events.push(`start:${input.origin.step}`);
              if (input.origin.step === "consumer" && index === 1) {
                yield* Deferred.succeed(launchReached, undefined);
                yield* Deferred.await(launchRelease);
                if (failLaunch) {
                  yield* Deferred.succeed(releaseConsumer, undefined);
                  return yield* new WorkflowAgentError({ reason: "Controlled launch failure" });
                }
              }
              return { threadId: input.thread ?? `thread-${input.origin.step}`, turnId: input.key };
            }),
          result: (turn) =>
            Effect.gen(function* () {
              const input = inputs.get(turn.turnId)!;
              if (input.origin.step === "plan")
                return {
                  ending: "completed" as const,
                  detail: "",
                  reply: "",
                  output: {
                    message: "Producer, review, middle and consume",
                    needsInput: false,
                    steps: [
                      plannedStep("producer"),
                      plannedStep("reviewed", ["producer"]),
                      plannedStep("middle", ["producer"]),
                      plannedStep("consumer", ["middle"]),
                    ],
                  },
                };
              if (input.origin.step === "consumer") yield* Deferred.await(releaseConsumer);
              return {
                ending: "completed" as const,
                detail: "",
                reply: "",
                output: {
                  needsInput: false,
                  text: `${input.origin.step} output #${runIndex.get(turn.turnId) ?? 1}`,
                },
              };
            }),
          interrupt: (target) =>
            Effect.gen(function* () {
              interrupts.push(target);
              events.push(`interrupt:${target.threadId}`);
              yield* Deferred.succeed(releaseConsumer, undefined);
              return "stopped" as const;
            }),
        });
        yield* withGoals(
          db,
          agents,
          Effect.gen(function* () {
            const goals = yield* WorkbenchGoals;
            const reviews = makeReviewOperations(
              createWorkbenchReviewService({ store: createWorkbenchReviewSqliteStore(db) }),
              {
                stopAfterReturn: (taskId, superseded) =>
                  goals.stopAfterReturn(taskId, superseded).pipe(Effect.ignore),
              },
            );
            const { taskId } = yield* goals.submit("project-1", "admin", {
              goal: "Reviewed goal with a consumer launch in flight",
              requestId: "stop-while-starting",
              reviewRequirements: {
                teamId: "team-1",
                rules: [{ ownerNodeId: "reviewed", ruleId: "quality" }],
              },
            });
            // The consumer's launch is in flight: the turn is not registered yet.
            yield* Deferred.await(launchReached);
            const [gate] = yield* reviews.listOpenReviews("reviewer-1");
            if (!gate) return yield* Effect.die("The review gate never opened.");

            yield* reviews.decideReview(
              {
                taskId,
                stepId: gate.stepId,
                attempt: gate.attempt,
                decision: "return",
                reason: "The producer output needs rework",
                returnToStepId: "producer",
                requestId: "stop-while-starting-decide",
              },
              { actorId: "reviewer-1" },
            );
            // Nothing to interrupt yet: the stop has to be queued against the attempt.
            expect(interrupts).toHaveLength(0);

            yield* Deferred.succeed(launchRelease, undefined);
            yield* goals.awaitIdle(taskId);
            if (failLaunch) {
              expect(interrupts).toEqual([]);
              expect(runs.get("consumer")).toBe(2);
            } else {
              expect(interrupts.map((target) => target.threadId)).toContain("thread-consumer");
              const interruptedAt = events.indexOf("interrupt:thread-consumer");
              expect(interruptedAt).toBeGreaterThanOrEqual(0);
              expect(events.lastIndexOf("start:consumer")).toBeGreaterThan(interruptedAt);
            }
          }),
          undefined,
        );
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
);

it.live("holds a replacement until the superseded turn's terminal read recovers (S48)", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const db = yield* Effect.acquireRelease(
        Effect.sync(() => database()),
        (db) => Effect.sync(() => db.close()),
      );
      db.prepare("UPDATE workbench_organization_revisions SET snapshot = ?").run(
        JSON.stringify({
          organization: {
            rootNodeId: "root",
            nodes: [
              node("root", []),
              node("producer", ["root"]),
              {
                ...node("reviewed", ["root"]),
                reviewRules: [
                  { id: "quality", taskType: "*", reviewerNodeId: "reviewer", required: true },
                ],
              },
              {
                ...node("reviewer", ["root"]),
                assignee: { kind: "person", personId: "reviewer-1" },
              },
              node("middle", ["root"]),
              node("consumer", ["root"]),
            ],
          },
        }),
      );
      const consumerRunning = Deferred.makeUnsafe<void>();
      const replacementStarted = Deferred.makeUnsafe<void>();
      const stopReadFailed = Deferred.makeUnsafe<void>();
      const callReadDone = Deferred.makeUnsafe<void>();
      let consumerStarts = 0;
      const releaseConsumer = Deferred.makeUnsafe<void>();
      const interrupts: Array<Parameters<WorkflowAgents["Service"]["interrupt"]>[0]> = [];
      const inputs = new Map<string, Parameters<WorkflowAgents["Service"]["start"]>[0]>();
      const resultReads = new Map<string, number>();
      const events: string[] = [];
      let recovered = false;
      const agents = WorkflowAgents.of({
        start: (input) =>
          Effect.sync(() => {
            inputs.set(input.key, input);
            events.push(`start:${input.origin.step}`);
            if (input.origin.step === "consumer" && ++consumerStarts > 1)
              Deferred.doneUnsafe(replacementStarted, Effect.void);
            return { threadId: input.thread ?? `thread-${input.origin.step}`, turnId: input.key };
          }),
        result: (turn) =>
          Effect.gen(function* () {
            const input = inputs.get(turn.turnId)!;
            if (input.origin.step === "plan")
              return {
                ending: "completed" as const,
                detail: "",
                reply: "",
                output: {
                  message: "Producer, review, middle and consume",
                  needsInput: false,
                  steps: [
                    plannedStep("producer"),
                    plannedStep("reviewed", ["producer"]),
                    plannedStep("middle", ["producer"]),
                    plannedStep("consumer", ["middle"]),
                  ],
                },
              };
            if (input.origin.step === "consumer") {
              const reads = (resultReads.get(turn.turnId) ?? 0) + 1;
              resultReads.set(turn.turnId, reads);
              if (reads === 1) {
                yield* Deferred.succeed(consumerRunning, undefined);
                yield* Deferred.succeed(callReadDone, undefined);
              }
              yield* Deferred.await(releaseConsumer);
              // The reader the stop opens fails until the test lets it recover.
              if (reads > 1 && !recovered) {
                yield* Deferred.succeed(stopReadFailed, undefined);
                return yield* new WorkflowAgentError({
                  reason: "The turn result is not readable yet.",
                });
              }
            }
            return {
              ending: "completed" as const,
              detail: "",
              reply: "",
              output: { needsInput: false, text: `${input.origin.step} output` },
            };
          }),
        interrupt: (target) =>
          Effect.gen(function* () {
            interrupts.push(target);
            events.push(`interrupt:${target.threadId}`);
            yield* Deferred.succeed(releaseConsumer, undefined);
            return "stopped" as const;
          }),
      });
      yield* withGoals(
        db,
        agents,
        Effect.gen(function* () {
          const goals = yield* WorkbenchGoals;
          const reviews = makeReviewOperations(
            createWorkbenchReviewService({ store: createWorkbenchReviewSqliteStore(db) }),
            {
              stopAfterReturn: (taskId, superseded) =>
                goals.stopAfterReturn(taskId, superseded).pipe(Effect.ignore),
            },
          );
          const { taskId } = yield* goals.submit("project-1", "admin", {
            goal: "Reviewed goal whose result read fails once",
            requestId: "terminal-read-recovers",
            reviewRequirements: {
              teamId: "team-1",
              rules: [{ ownerNodeId: "reviewed", ruleId: "quality" }],
            },
          });
          yield* Deferred.await(consumerRunning);
          const [gate] = yield* reviews.listOpenReviews("reviewer-1");
          if (!gate) return yield* Effect.die("The review gate never opened.");

          yield* reviews.decideReview(
            {
              taskId,
              stepId: gate.stepId,
              attempt: gate.attempt,
              decision: "return",
              reason: "The producer output needs rework",
              returnToStepId: "producer",
              requestId: "terminal-read-decide",
            },
            { actorId: "reviewer-1" },
          );
          // The result read fails, so the replacement must not start on the acknowledgement.
          yield* Deferred.await(callReadDone);
          yield* Deferred.await(stopReadFailed);
          expect(yield* Deferred.isDone(replacementStarted)).toBe(false);
          expect(interrupts.length).toBeGreaterThan(0);

          recovered = true;
          yield* Deferred.await(replacementStarted).pipe(Effect.timeout("10 seconds"));
          yield* goals.awaitIdle(taskId);
          expect(events.lastIndexOf("start:consumer")).toBeGreaterThan(
            events.indexOf("interrupt:thread-consumer"),
          );
        }),
        undefined,
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

it.live(
  "returns the review receipt while the stop is held, and the replacement waits for terminal (S48)",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const db = yield* Effect.acquireRelease(
          Effect.sync(() => database()),
          (db) => Effect.sync(() => db.close()),
        );
        db.prepare("UPDATE workbench_organization_revisions SET snapshot = ?").run(
          JSON.stringify({
            organization: {
              rootNodeId: "root",
              nodes: [
                node("root", []),
                node("producer", ["root"]),
                {
                  ...node("reviewed", ["root"]),
                  reviewRules: [
                    { id: "quality", taskType: "*", reviewerNodeId: "reviewer", required: true },
                  ],
                },
                {
                  ...node("reviewer", ["root"]),
                  assignee: { kind: "person", personId: "reviewer-1" },
                },
                node("middle", ["root"]),
                node("consumer", ["root"]),
              ],
            },
          }),
        );
        const callReadDone = Deferred.makeUnsafe<void>();
        const stopInterrupted = Deferred.makeUnsafe<void>();
        const stopReadHeld = Deferred.makeUnsafe<void>();
        const terminalGate = Deferred.makeUnsafe<void>();
        const replacementStarted = Deferred.makeUnsafe<void>();
        const inputs = new Map<string, Parameters<WorkflowAgents["Service"]["start"]>[0]>();
        const resultReads = new Map<string, number>();
        let consumerStarts = 0;
        const agents = WorkflowAgents.of({
          start: (input) =>
            Effect.sync(() => {
              inputs.set(input.key, input);
              if (input.origin.step === "consumer" && ++consumerStarts > 1)
                Deferred.doneUnsafe(replacementStarted, Effect.void);
              return { threadId: input.thread ?? `thread-${input.origin.step}`, turnId: input.key };
            }),
          result: (turn) =>
            Effect.gen(function* () {
              const input = inputs.get(turn.turnId)!;
              if (input.origin.step === "plan")
                return {
                  ending: "completed" as const,
                  detail: "",
                  reply: "",
                  output: {
                    message: "Producer, review, middle and consume",
                    needsInput: false,
                    steps: [
                      plannedStep("producer"),
                      plannedStep("reviewed", ["producer"]),
                      plannedStep("middle", ["producer"]),
                      plannedStep("consumer", ["middle"]),
                    ],
                  },
                };
              if (input.origin.step === "consumer") {
                const reads = (resultReads.get(turn.turnId) ?? 0) + 1;
                resultReads.set(turn.turnId, reads);
                if (reads === 1) yield* Deferred.succeed(callReadDone, undefined);
                if (reads > 1) {
                  // The stop's terminal read is held: the guard must not release on the interrupt.
                  yield* Deferred.succeed(stopReadHeld, undefined);
                  yield* Deferred.await(terminalGate);
                }
              }
              return {
                ending: "completed" as const,
                detail: "",
                reply: "",
                output: { needsInput: false, text: `${input.origin.step} output` },
              };
            }),
          interrupt: (target) =>
            Effect.sync(() => {
              void target;
              Deferred.doneUnsafe(stopInterrupted, Effect.void);
              return "stopped" as const;
            }),
        });
        yield* withGoals(
          db,
          agents,
          Effect.gen(function* () {
            const goals = yield* WorkbenchGoals;
            const reviews = makeReviewOperations(
              createWorkbenchReviewService({ store: createWorkbenchReviewSqliteStore(db) }),
              {
                stopAfterReturn: (taskId, superseded) =>
                  goals.stopAfterReturn(taskId, superseded).pipe(Effect.ignore),
              },
            );
            const { taskId } = yield* goals.submit("project-1", "admin", {
              goal: "Reviewed goal whose stop is held",
              requestId: "held-stop",
              reviewRequirements: {
                teamId: "team-1",
                rules: [{ ownerNodeId: "reviewed", ruleId: "quality" }],
              },
            });
            yield* Deferred.await(callReadDone);
            const gate = (yield* reviews.listOpenReviews("reviewer-1"))[0];
            if (!gate) return yield* Effect.die("The review gate never opened.");

            // The receipt returns while the stop is still held: it must not wait on the stop.
            yield* reviews.decideReview(
              {
                taskId,
                stepId: gate.stepId,
                attempt: gate.attempt,
                decision: "return",
                reason: "The producer output needs rework",
                returnToStepId: "producer",
                requestId: "held-stop-decide",
              },
              { actorId: "reviewer-1" },
            );
            yield* Deferred.await(stopInterrupted);
            yield* Deferred.await(stopReadHeld);
            // Terminal is unproven, so the replacement may not launch yet.
            expect(yield* Deferred.isDone(replacementStarted)).toBe(false);

            yield* Deferred.succeed(terminalGate, undefined);
            yield* Deferred.await(replacementStarted).pipe(Effect.timeout("10 seconds"));
            yield* goals.awaitIdle(taskId);
          }),
          undefined,
        );
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
);

const inputIsLeaf = (input: Parameters<WorkflowAgents["Service"]["start"]>[0]) =>
  input.key.includes("/leaf/");

const withGoals = <Value, Error>(
  db: NodeSqlite.DatabaseSync,
  agents: WorkflowAgents["Service"],
  test: Effect.Effect<
    Value,
    Error,
    | WorkbenchGoals
    | Files.WorkbenchFiles
    | Scope.Scope
    | T3AgentDeltaFile.T3AgentDeltaFile
    | ServerSettings.ServerSettingsService
    | Workflows.Workflows
  >,
  storageRoot?: string | GoalProject["Service"]["resolve"],
  providerLayer: Layer.Layer<ProviderRegistry> = providers,
  registeredVersions: readonly number[] = [1, 2],
  wrapWorkflows?: (service: Workflows.Workflows["Service"]) => Workflows.Workflows["Service"],
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root =
        typeof storageRoot === "string" ? storageRoot : yield* fs.makeTempDirectoryScoped();
      const database = Layer.effect(GoalDatabase, makeGoalDatabase(db));
      const fileLayer = Files.layerAt({ storageRoot: root }).pipe(
        Layer.provide(layerTasks),
        Layer.provide(WorkflowStore.layer),
        Layer.provide(database),
        Layer.provide(
          Layer.mock(WorkbenchDispatchStore)({
            get: (taskId) => Effect.fail(new WorkbenchTaskNotFound({ taskId })),
          }),
        ),
        Layer.provide(
          Layer.mock(ProjectRepository.ProjectRepository)({
            findById: (projectId) => Effect.succeed({ id: projectId } as never),
          }),
        ),
      );
      const executionLayer = GoalExecution.layer.pipe(
        Layer.provide(layerPersistence),
        Layer.provideMerge(fileLayer),
        Layer.provide(
          Layer.succeed(GoalProject, {
            find: () => Effect.succeed(ProjectId.make("t3-project-1")),
            resolve:
              typeof storageRoot === "function"
                ? storageRoot
                : () => Effect.succeed(ProjectId.make("t3-project-1")),
          }),
        ),
        Layer.provide(database),
        Layer.provide(Layer.succeed(WorkflowAgents, agents)),
        Layer.provide(providerLayer),
        Layer.provideMerge(agentPreferences),
        Layer.provide(NodeServices.layer),
      );
      const sqlLayer = NodeSqliteClient.layer({
        filename: db.location() ?? ":memory:",
        readerWorker: false,
        writerWorker: false,
      });
      const migrations = Layer.effectDiscard(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const existing = yield* sql`SELECT 1 FROM sqlite_master WHERE name='workflow_runs'`;
          if (existing.length === 0)
            yield* Effect.andThen(WorkflowsMigration, WorkflowSkippedRunsMigration).pipe(
              Effect.andThen(WorkflowRunTagsMigration),
              Effect.andThen(WorkflowMailSenderMigration),
              Effect.andThen(WorkflowPoolsMigration),
            );
        }),
      ).pipe(Layer.provideMerge(sqlLayer));
      const runtime = Layer.unwrap(
        Effect.map(GoalExecution.GoalExecution, (execution) =>
          Layer.effect(
            Workflows.Workflows,
            Effect.map(Workflows.Workflows, (service) =>
              guardGoalStarts(wrapWorkflows?.(service) ?? service, execution),
            ),
          ).pipe(
            Layer.provide(
              WorkflowEngine.layer(
                registeredVersions.map((version) =>
                  version === 1
                    ? makeWorkbenchGoalExecutor(execution)
                    : workflow(
                        GOAL_EXECUTOR_NAME,
                        { version, payload: WorkbenchGoalRunPayload, returns: Schema.Void },
                        () =>
                          Effect.die(
                            "A goal must never implicitly select another executor version.",
                          ),
                      ),
                ),
              ),
            ),
          ),
        ),
      ).pipe(
        Layer.provideMerge(executionLayer),
        Layer.provide(Layer.succeed(WorkflowAgents, agents)),
        Layer.provide(Layer.succeed(WorkflowForge.WorkflowForge, WorkflowForge.unavailable)),
        Layer.provide(migrations),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(NodeServices.layer),
      );
      return yield* test.pipe(Effect.provide(layer.pipe(Layer.provideMerge(runtime))));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

it.effect("pauses the old round on an accepted task-level = and restores it on cancel", () =>
  Effect.gen(function* () {
    const db = database();
    const agents = scriptedAgents((input) =>
      Effect.succeed(
        input.origin.step === "plan"
          ? {
              message: "Research and draft",
              needsInput: false,
              steps: [plannedStep("research"), plannedStep("draft")],
            }
          : input.origin.step === "draft"
            ? { needsInput: true, text: "What is the budget?" }
            : input.origin.step === "clarification"
              ? "Please tell us the budget."
              : input.origin.step === "research"
                ? { needsInput: false, text: "Verified research" }
                : "Formal conclusion",
      ),
    );
    yield* withGoals(
      db,
      agents.service,
      Effect.gen(function* () {
        const goals = yield* WorkbenchGoals;
        const { taskId } = yield* goals.submit("project-1", "admin", {
          goal: "Budget report",
          requestId: "replan-pause",
        });
        yield* goals.awaitIdle(taskId);
        expect(yield* goals.get("project-1", taskId)).toMatchObject({
          status: "waiting_input",
          steps: [
            { id: "research", status: "succeeded" },
            { id: "draft", status: "waiting_input" },
          ],
        });
        const beforeDispatch = agents.calls.filter(
          (call) => !["plan", "replan"].includes(call.origin.step),
        ).length;

        yield* goals.changeTask("project-1", taskId, "admin", {
          requestId: "change-1",
          text: "先做人审",
          materialIds: [],
        });
        yield* goals.awaitIdle(taskId);
        expect(yield* goals.get("project-1", taskId)).toMatchObject({
          status: "replanning",
          taskReplan: {
            requestId: "change-1",
            revisions: 1,
            pause: "paused",
            pausedFrom: "waiting_input",
          },
        });

        // Continued `=` revises the same replan and invalidates the earlier one.
        yield* goals.changeTask("project-1", taskId, "admin", {
          requestId: "change-2",
          text: "还是先研究",
          materialIds: [],
        });
        yield* goals.awaitIdle(taskId);
        expect((yield* goals.get("project-1", taskId)).taskReplan).toMatchObject({
          requestId: "change-2",
          revisions: 2,
        });

        // An old-round step action is refused while paused, without being queued.
        const refusal = yield* goals
          .adjust(
            "project-1",
            taskId,
            "admin",
            {
              requestId: "step-1",
              action: "retry",
              stepId: "draft",
              attempt: 1,
              nodeId: "draft",
              planVersionId: "goal-plan/stale",
              text: "retry",
            },
            { allowMaterials: false },
          )
          .pipe(Effect.flip);
        expect(refusal).toMatchObject({ code: "replan_paused" });

        // Pausing never dispatches new work; only the replan preview planning runs.
        expect(
          agents.calls.filter((call) => !["plan", "replan"].includes(call.origin.step)),
        ).toHaveLength(beforeDispatch);

        const cancelled = yield* goals.cancelTaskChange("project-1", taskId, "admin", {
          requestId: "change-2",
        });
        expect(cancelled).toMatchObject({ restored: true });
        const restored = yield* goals.get("project-1", taskId);
        expect(restored).toMatchObject({
          status: "waiting_input",
          steps: [
            { id: "research", status: "succeeded" },
            { id: "draft", status: "pending" },
          ],
        });
        expect(restored.taskReplan).toBeUndefined();
      }),
    ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
  }),
);

it.effect("stops an active old turn before pausing and resumes it with a fresh run on cancel", () =>
  Effect.gen(function* () {
    const db = database();
    const draftStarted = yield* Deferred.make<void>();
    const releaseStop = yield* Deferred.make<void>();
    const stopRequested = yield* Deferred.make<void>();
    const interrupted: Array<Parameters<WorkflowAgents["Service"]["interrupt"]>[0]> = [];
    const starts: Array<Parameters<WorkflowAgents["Service"]["start"]>[0]> = [];
    const agents = scriptedAgents((input) =>
      Effect.succeed(
        input.origin.step === "plan"
          ? {
              message: "Research and draft",
              needsInput: false,
              steps: [plannedStep("research"), plannedStep("draft", ["research"])],
            }
          : input.origin.step === "research"
            ? { needsInput: false, text: "Verified research" }
            : { needsInput: false, text: "Late draft" },
      ),
    );
    // An active controlled Provider: the draft turn neither ends until it is stopped.
    const service = WorkflowAgents.of({
      ...agents.service,
      start: (input) =>
        Effect.sync(() => {
          starts.push(input);
        }).pipe(Effect.andThen(agents.service.start(input))),
      result: (turn) =>
        turn.threadId === "thread-draft"
          ? Deferred.succeed(draftStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseStop)),
              Effect.as({ ending: "stopped", detail: "Cancelled", reply: "" } as const),
            )
          : agents.service.result(turn),
      interrupt: (target) =>
        Effect.sync(() => {
          interrupted.push(target);
        }).pipe(
          Effect.andThen(Deferred.succeed(stopRequested, undefined)),
          Effect.andThen(Deferred.await(releaseStop)),
          Effect.as("stopped" as const),
        ),
    });
    yield* withGoals(
      db,
      service,
      Effect.gen(function* () {
        const goals = yield* WorkbenchGoals;
        const { taskId } = yield* goals.submit("project-1", "admin", {
          goal: "Budget report",
          requestId: "replan-stop",
        });
        yield* Deferred.await(draftStarted);
        expect(yield* goals.get("project-1", taskId)).toMatchObject({
          status: "running",
          steps: [
            { id: "research", status: "succeeded" },
            { id: "draft", status: "running" },
          ],
        });
        const draftStartsBefore = starts.filter((entry) => entry.origin.step === "draft").length;

        const change = yield* Effect.forkChild(
          goals.changeTask("project-1", taskId, "admin", {
            requestId: "change-stop",
            text: "换顺序",
            materialIds: [],
          }),
        );
        // The stop request must reach the exact active turn before the replan pauses.
        yield* Deferred.await(stopRequested);
        expect(interrupted).toEqual([
          expect.objectContaining({ threadId: "thread-draft", turnId: expect.any(String) }),
        ]);
        expect((yield* goals.get("project-1", taskId)).taskReplan).toMatchObject({
          pause: "pausing",
        });
        // No replacement run is issued before the stop is terminal.
        expect(starts.filter((entry) => entry.origin.step === "draft").length).toBe(
          draftStartsBefore,
        );

        yield* Deferred.succeed(releaseStop, undefined);
        yield* Fiber.join(change);
        yield* goals.awaitIdle(taskId);
        expect((yield* goals.get("project-1", taskId)).taskReplan).toMatchObject({
          pause: "paused",
        });

        // Cancel after the terminal stop resumes the unfinished step on a fresh attempt.
        yield* goals.cancelTaskChange("project-1", taskId, "admin", { requestId: "change-stop" });
        yield* goals.awaitIdle(taskId);
        expect(starts.filter((entry) => entry.origin.step === "draft").length).toBeGreaterThan(
          draftStartsBefore,
        );
        expect(yield* goals.get("project-1", taskId)).toMatchObject({
          steps: [
            { id: "research", status: "succeeded" },
            expect.objectContaining({ id: "draft" }),
          ],
        });
      }).pipe(Effect.ensuring(Deferred.succeed(releaseStop, undefined).pipe(Effect.ignore))),
    ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
  }),
);

it.effect("cancels while pausing: projects restoring, holds the old attempt, then restores", () =>
  Effect.gen(function* () {
    const db = database();
    const draftStarted = yield* Deferred.make<void>();
    const releaseStop = yield* Deferred.make<void>();
    const stopRequested = yield* Deferred.make<void>();
    const starts: Array<Parameters<WorkflowAgents["Service"]["start"]>[0]> = [];
    const agents = scriptedAgents((input) =>
      Effect.succeed(
        input.origin.step === "plan"
          ? {
              message: "Research and draft",
              needsInput: false,
              steps: [plannedStep("research"), plannedStep("draft", ["research"])],
            }
          : input.origin.step === "research"
            ? { needsInput: false, text: "Verified research" }
            : { needsInput: false, text: "Late draft" },
      ),
    );
    const service = WorkflowAgents.of({
      ...agents.service,
      start: (input) =>
        Effect.sync(() => {
          starts.push(input);
        }).pipe(Effect.andThen(agents.service.start(input))),
      result: (turn) =>
        turn.threadId === "thread-draft"
          ? Deferred.succeed(draftStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseStop)),
              Effect.as({ ending: "stopped", detail: "Cancelled", reply: "" } as const),
            )
          : agents.service.result(turn),
      interrupt: () =>
        Deferred.succeed(stopRequested, undefined).pipe(
          Effect.andThen(Deferred.await(releaseStop)),
          Effect.as("stopped" as const),
        ),
    });
    yield* withGoals(
      db,
      service,
      Effect.gen(function* () {
        const goals = yield* WorkbenchGoals;
        const { taskId } = yield* goals.submit("project-1", "admin", {
          goal: "Budget report",
          requestId: "replan-restoring",
        });
        yield* Deferred.await(draftStarted);
        const draftStartsBefore = starts.filter((entry) => entry.origin.step === "draft").length;

        const change = yield* Effect.forkChild(
          goals.changeTask("project-1", taskId, "admin", {
            requestId: "change-restoring",
            text: "换顺序",
            materialIds: [],
          }),
        );
        yield* Deferred.await(stopRequested);

        // Cancel while the stop is outstanding: the request is accepted and the
        // restore is projected, but the old attempt is held.
        const cancel = yield* goals.cancelTaskChange("project-1", taskId, "admin", {
          requestId: "cancel-restoring",
        });
        expect(cancel).toMatchObject({ restored: false, restoring: true });
        const confirm = yield* goals
          .confirmTaskChange("project-1", taskId, "admin", {
            requestId: "confirm-after-restore",
            planVersionId: "goal-plan/preview",
          })
          .pipe(Effect.flip);
        expect(confirm).toMatchObject({
          status: 409,
          code: "not_ready",
          message: "正在恢复旧轮，不能确认新版。",
        });
        expect(yield* goals.get("project-1", taskId)).toMatchObject({
          status: "replanning",
          taskReplan: { pause: "pausing", restore: { requestId: "cancel-restoring" } },
          steps: [
            { id: "research", status: "succeeded" },
            { id: "draft", status: "running" },
          ],
        });
        expect(starts.filter((entry) => entry.origin.step === "draft").length).toBe(
          draftStartsBefore,
        );
        // An exact cancel replay keeps the same restore request.
        expect(
          yield* goals.cancelTaskChange("project-1", taskId, "admin", {
            requestId: "cancel-restoring",
          }),
        ).toMatchObject({ restored: false, restoring: true });

        yield* Deferred.succeed(releaseStop, undefined);
        yield* Fiber.join(change);
        yield* goals.awaitIdle(taskId);
        // The same round is restored and the unfinished step gets a new attempt.
        expect((yield* goals.get("project-1", taskId)).taskReplan).toBeUndefined();
        expect(starts.filter((entry) => entry.origin.step === "draft").length).toBeGreaterThan(
          draftStartsBefore,
        );
        expect(yield* goals.get("project-1", taskId)).toMatchObject({
          steps: [
            { id: "research", status: "succeeded" },
            expect.objectContaining({ id: "draft" }),
          ],
        });
        // The completed restore answers the same request with the same receipt.
        expect(
          yield* goals.cancelTaskChange("project-1", taskId, "admin", {
            requestId: "cancel-restoring",
          }),
        ).toMatchObject({ restored: true, restoring: false });
      }).pipe(Effect.ensuring(Deferred.succeed(releaseStop, undefined).pipe(Effect.ignore))),
    ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
  }),
);

it.effect("lists a restoring task so a restart can recover the same round", () =>
  Effect.sync(() => {
    const db = database();
    const store = openGoalStore(db);
    const created = store.create(
      "project-1",
      "admin",
      { goal: "Budget report", requestId: "restart-restore" },
      () => {},
    );
    store.mutate(created.taskId, (state) => {
      state.status = "replanning";
      state.taskReplan = {
        replanId: "replan-1",
        requestId: "change-1",
        text: "换顺序",
        revisions: 1,
        acceptedAt: "2024-01-01T00:00:00.000Z",
        pausedFrom: "running",
        pause: "pausing",
        restore: { requestId: "cancel-1", requestedAt: "2024-01-01T00:00:10.000Z" },
      };
    });
    // The recovery query finds it.
    expect(store.pendingTaskReplanStops()).toEqual([created.taskId]);
    db.close();
  }),
);

it.effect.each([
  { name: "no tools", tools: [], tokenLimit: null },
  { name: "read allowlist", tools: ["read"], tokenLimit: null },
  { name: "token cap", tools: null, tokenLimit: 8000 },
])("refuses an explicit root policy $name before starting a turn", ({ tools, tokenLimit }) =>
  Effect.gen(function* () {
    const db = database();
    const organization = {
      rootNodeId: "root",
      nodes: [{ ...node("root", []), tools, tokenLimit }],
    };
    db.prepare("UPDATE workbench_organization_revisions SET snapshot=?").run(
      JSON.stringify({ organization }),
    );
    const agents = scriptedAgents(() => Effect.succeed("must not run"));
    yield* withGoals(
      db,
      agents.service,
      Effect.gen(function* () {
        const goals = yield* WorkbenchGoals;
        const { taskId } = yield* goals.submit("project-1", "admin", {
          goal: "Restricted goal",
          requestId: "restricted",
        });
        yield* goals.awaitIdle(taskId);
        expect(yield* goals.get("project-1", taskId)).toMatchObject({
          status: "failed",
          result: null,
          message: expect.stringContaining("cannot enforce"),
        });
        expect(agents.calls).toEqual([]);
      }),
    ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
  }),
);

it.effect.each([
  { name: "no tools", tools: [], tokenLimit: null },
  { name: "read allowlist", tools: ["read"], tokenLimit: null },
  { name: "token cap", tools: null, tokenLimit: 8000 },
])("refuses an explicit leaf policy $name before starting its turn", ({ tools, tokenLimit }) =>
  Effect.gen(function* () {
    const db = database();
    db.prepare("UPDATE workbench_organization_revisions SET snapshot=?").run(
      JSON.stringify({
        organization: {
          rootNodeId: "root",
          nodes: [node("root", []), { ...node("research", ["root"]), tools, tokenLimit }],
        },
      }),
    );
    const agents = scriptedAgents(() =>
      Effect.succeed({ message: "Research", needsInput: false, steps: [plannedStep("research")] }),
    );
    yield* withGoals(
      db,
      agents.service,
      Effect.gen(function* () {
        const goals = yield* WorkbenchGoals;
        const { taskId } = yield* goals.submit("project-1", "admin", {
          goal: "Restricted leaf",
          requestId: "restricted-leaf",
        });
        yield* goals.awaitIdle(taskId);
        expect(yield* goals.get("project-1", taskId)).toMatchObject({
          status: "failed",
          result: null,
          message: expect.stringContaining("cannot enforce"),
        });
        expect(agents.calls.map((input) => input.origin.step)).toEqual(["plan", "proactive"]);
      }),
    ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
  }),
);

it.effect(
  "keeps legacy saved outputs readable but refuses new turns against their pinned empty allowlist",
  () =>
    Effect.gen(function* () {
      const db = database();
      const agents = scriptedAgents((input) =>
        Effect.succeed(
          input.origin.step === "plan"
            ? { message: "Research", needsInput: false, steps: [plannedStep("research")] }
            : "saved evidence",
        ),
      );
      yield* withGoals(
        db,
        agents.service,
        Effect.gen(function* () {
          const goals = yield* WorkbenchGoals;
          const { taskId } = yield* goals.submit("project-1", "admin", {
            goal: "Legacy report",
            requestId: "legacy-output",
          });
          yield* goals.awaitIdle(taskId);
          const saved = yield* goals.get("project-1", taskId);
          expect(saved.status).toBe("completed");
          const row = db
            .prepare("SELECT snapshot FROM workbench_goals WHERE task_id=?")
            .get(taskId) as { snapshot: string };
          const legacy = JSON.parse(row.snapshot) as GoalState;
          legacy.executionContext = {
            ...legacy.executionContext!,
            organization: {
              ...legacy.executionContext!.organization,
              nodes: legacy.executionContext!.organization.nodes.map((role) => ({
                ...role,
                tools: [],
              })),
            },
          };
          delete legacy.reviewRequirements;
          openGoalStore(db).pinPlan(legacy, legacy.executionContext);
          db.prepare("UPDATE workbench_goals SET snapshot=? WHERE task_id=?").run(
            JSON.stringify(legacy),
            taskId,
          );
          const outputs = db
            .prepare(
              "SELECT * FROM workbench_goal_activities WHERE task_id=? ORDER BY activity_key",
            )
            .all(taskId);
          const results = db
            .prepare("SELECT * FROM workbench_goal_results WHERE task_id=?")
            .all(taskId);
          const calls = agents.calls.length;
          yield* goals.message("project-1", taskId, "admin", {
            text: "Run again",
            requestId: "legacy-retry",
          });
          yield* goals.awaitIdle(taskId);
          expect(yield* goals.get("project-1", taskId)).toMatchObject({
            status: "completed",
            result: saved.result,
            steps: saved.steps,
            message: expect.stringContaining("cannot enforce"),
          });
          expect(agents.calls).toHaveLength(calls);
          expect(
            db
              .prepare(
                "SELECT * FROM workbench_goal_activities WHERE task_id=? ORDER BY activity_key",
              )
              .all(taskId),
          ).toEqual(outputs);
          expect(
            db.prepare("SELECT * FROM workbench_goal_results WHERE task_id=?").all(taskId),
          ).toEqual(results);
          const updated = JSON.parse(
            (
              db.prepare("SELECT snapshot FROM workbench_goals WHERE task_id=?").get(taskId) as {
                snapshot: string;
              }
            ).snapshot,
          ) as GoalState;
          expect(updated.executionContext).toEqual(legacy.executionContext);
        }),
      ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
    }),
);

it.effect.each(["root", "research"])("refuses a capability node as the %s executor", (target) =>
  Effect.gen(function* () {
    const db = database();
    db.prepare("UPDATE workbench_organization_revisions SET snapshot=?").run(
      JSON.stringify({
        organization: {
          rootNodeId: "root",
          nodes: [node("root", []), node("research", ["root"])].map((entry) =>
            entry.id === target ? { ...entry, type: "capability" } : entry,
          ),
        },
      }),
    );
    const agents = scriptedAgents((input) =>
      Effect.succeed(
        input.origin.step === "plan"
          ? { message: "Research", needsInput: false, steps: [plannedStep("research")] }
          : "must not run",
      ),
    );
    yield* withGoals(
      db,
      agents.service,
      Effect.gen(function* () {
        const goals = yield* WorkbenchGoals;
        const { taskId } = yield* goals.submit("project-1", "admin", {
          goal: "Role-only execution",
          requestId: "role",
        });
        yield* goals.awaitIdle(taskId);
        expect(yield* goals.get("project-1", taskId)).toMatchObject({
          status: "failed",
          result: null,
          message: expect.stringContaining("role"),
        });
        expect(agents.calls.map((input) => input.origin.step)).toEqual(
          target === "root" ? [] : ["plan", "proactive"],
        );
      }),
    ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
  }),
);

it.effect.each([
  { name: "missing", patch: null },
  { name: "disabled", patch: { enabled: false } },
  { name: "not installed", patch: { installed: false } },
  { name: "unauthenticated", patch: { auth: { status: "unauthenticated" } } },
  { name: "error", patch: { status: "error" } },
  { name: "disabled status", patch: { status: "disabled" } },
  { name: "unavailable", patch: { availability: "unavailable" } },
  { name: "missing model", patch: { models: [] } },
])("provider defaults do not bypass $name provider eligibility", ({ patch }) =>
  Effect.gen(function* () {
    const db = database();
    const agents = scriptedAgents(() => Effect.succeed("must not run"));
    const catalog = Layer.mock(ProviderRegistry)({
      getProviders: Effect.succeed(
        patch === null ? [] : [Object.assign({}, providerSnapshots[0], patch) as never],
      ),
    });
    yield* withGoals(
      db,
      agents.service,
      Effect.gen(function* () {
        const goals = yield* WorkbenchGoals;
        const { taskId } = yield* goals.submit("project-1", "admin", {
          goal: "Unconstrained but eligible",
          requestId: "eligibility",
        });
        yield* goals.awaitIdle(taskId);
        expect(yield* goals.get("project-1", taskId)).toMatchObject({
          status: "failed",
          result: null,
          message: expect.stringContaining("unavailable"),
        });
        expect(agents.calls).toEqual([]);
      }),
      undefined,
      catalog,
    ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
  }),
);

it.effect("pins goal and clarification files immutably across retries and restart", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped();
    const filename = path.join(root, "goals.sqlite");
    const db = database(filename);
    const actor = { kind: "workbench-admin", userId: "admin" } as const;
    const agents = scriptedAgents((input) =>
      Effect.succeed(
        input.origin.step === "plan"
          ? { message: "Please attach the budget", needsInput: true, steps: [] }
          : "evidence",
      ),
    );
    const saved = yield* withGoals(
      db,
      agents.service,
      Effect.gen(function* () {
        const files = yield* Files.WorkbenchFiles;
        const goals = yield* WorkbenchGoals;
        const material = yield* files.stage({
          scope: { kind: "project", projectId: "project-1" },
          actor,
          file: {
            name: "brief.txt",
            mimeType: "text/plain",
            bytes: new TextEncoder().encode("original brief bytes"),
          },
        });
        const input = {
          goal: "Use the attached brief",
          requestId: "files",
          materialIds: [material.materialId],
        };
        const created = yield* goals.submit("project-1", "admin", input, { allowMaterials: true });
        yield* goals.awaitIdle(created.taskId);
        expect(agents.calls[0]?.materials?.materialIds).toEqual([material.materialId]);
        yield* files.remove({ projectId: "project-1", actor, materialId: material.materialId });
        expect(yield* goals.submit("project-1", "admin", input, { allowMaterials: true })).toEqual(
          created,
        );
        expect(
          yield* goals
            .submit("project-1", "other", input, { allowMaterials: true })
            .pipe(Effect.flip),
        ).toMatchObject({
          status: 409,
        });
        expect(
          yield* goals
            .submit("project-1", "admin", { ...input, materialIds: [] }, { allowMaterials: true })
            .pipe(Effect.flip),
        ).toMatchObject({ status: 409 });
        return { ...created, materialId: material.materialId, input };
      }),
      root,
    );
    db.close();
    const reopened = new NodeSqlite.DatabaseSync(filename);
    yield* withGoals(
      reopened,
      agents.service,
      Effect.gen(function* () {
        const files = yield* Files.WorkbenchFiles;
        const goals = yield* WorkbenchGoals;
        expect(
          yield* goals.submit("project-1", "admin", saved.input, { allowMaterials: true }),
        ).toEqual({
          taskId: saved.taskId,
        });
        const original = yield* files.read({
          projectId: "project-1",
          taskId: saved.taskId,
          actor,
          materialId: saved.materialId,
        });
        expect(new TextDecoder().decode(original.bytes)).toBe("original brief bytes");
        const budget = yield* files.stage({
          scope: { kind: "project", projectId: "project-1" },
          actor,
          file: {
            name: "budget.txt",
            mimeType: "text/plain",
            bytes: new TextEncoder().encode("budget is 42"),
          },
        });
        const answer = {
          text: "Budget attached",
          requestId: "budget",
          materialIds: [budget.materialId],
        };
        yield* goals.message("project-1", saved.taskId, "admin", answer, { allowMaterials: true });
        yield* goals.awaitIdle(saved.taskId);
        yield* files.remove({ projectId: "project-1", actor, materialId: budget.materialId });
        yield* goals.message("project-1", saved.taskId, "admin", answer, { allowMaterials: true });
        yield* goals.awaitIdle(saved.taskId);
        expect(agents.calls.at(-1)?.materials?.materialIds).toEqual([
          saved.materialId,
          budget.materialId,
        ]);
        expect(
          yield* goals
            .message(
              "project-1",
              saved.taskId,
              "admin",
              { ...answer, materialIds: [] },
              { allowMaterials: true },
            )
            .pipe(Effect.flip),
        ).toMatchObject({ status: 409 });
        expect(
          yield* goals
            .message("other-project", saved.taskId, "admin", answer, { allowMaterials: true })
            .pipe(Effect.flip),
        ).toMatchObject({ status: 404 });
        expect((yield* goals.get("project-1", saved.taskId)).conversation?.at(-2)).toMatchObject({
          materialIds: [budget.materialId],
        });
      }),
      root,
    ).pipe(Effect.ensuring(Effect.sync(() => reopened.close())));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "keeps a message-scoped attachment out of the task materials while the root turn reads it",
  () =>
    Effect.gen(function* () {
      const db = database();
      const agents = scriptedAgents((input) =>
        Effect.succeed(
          input.origin.step === "plan"
            ? { message: "Please attach the budget", needsInput: true, steps: [] }
            : "evidence",
        ),
      );
      yield* withGoals(
        db,
        agents.service,
        Effect.gen(function* () {
          const goals = yield* WorkbenchGoals;
          const files = yield* Files.WorkbenchFiles;
          const actor = { kind: "workbench-admin", userId: "admin" } as const;
          const brief = yield* files.stage({
            scope: { kind: "project", projectId: "project-1" },
            actor,
            file: {
              name: "brief.txt",
              mimeType: "text/plain",
              bytes: new TextEncoder().encode("original brief bytes"),
            },
          });
          const { taskId } = yield* goals.submit(
            "project-1",
            "admin",
            {
              goal: "Use the attached brief",
              requestId: "scoped",
              materialIds: [brief.materialId],
            },
            { allowMaterials: true },
          );
          yield* goals.awaitIdle(taskId);
          const budget = yield* files.stage({
            scope: { kind: "project", projectId: "project-1" },
            actor,
            file: {
              name: "budget.txt",
              mimeType: "text/plain",
              bytes: new TextEncoder().encode("budget is 42"),
            },
          });
          const answer = {
            text: "Budget attached to this message",
            requestId: "message-scoped",
            materialIds: [budget.materialId],
            messageScopedMaterials: true as const,
          };
          yield* goals.message("project-1", taskId, "admin", answer, { allowMaterials: true });
          yield* goals.awaitIdle(taskId);
          const snapshot = yield* goals.get("project-1", taskId);
          // The task keeps only its own brief; the message attachment never joins it.
          expect(snapshot.materialIds).toEqual([brief.materialId]);
          const stored = JSON.parse(
            (
              db.prepare("SELECT snapshot FROM workbench_goals WHERE task_id=?").get(taskId) as {
                snapshot: string;
              }
            ).snapshot,
          ) as { messages: Array<Record<string, unknown>> };
          expect(
            stored.messages.find((message) => message.requestId === "message-scoped"),
          ).toMatchObject({ messageScopedMaterials: true, materialIds: [budget.materialId] });
          // The root turn still reads both the task brief and this message's budget.
          expect(agents.calls.at(-1)?.materials?.materialIds).toEqual([
            brief.materialId,
            budget.materialId,
          ]);
          const callCount = agents.calls.length;
          // Replaying the same request is idempotent: no second turn and no task material change.
          yield* goals.message("project-1", taskId, "admin", answer, { allowMaterials: true });
          yield* goals.awaitIdle(taskId);
          expect(agents.calls).toHaveLength(callCount);
          expect((yield* goals.get("project-1", taskId)).materialIds).toEqual([brief.materialId]);
        }),
      ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
    }),
);

it.effect(
  "requires explicit material access for attached submissions, replays and text followups",
  () =>
    Effect.gen(function* () {
      const db = database();
      const agents = scriptedAgents(() =>
        Effect.succeed({ message: "More detail?", needsInput: true, steps: [] }),
      );
      yield* withGoals(
        db,
        agents.service,
        Effect.gen(function* () {
          const goals = yield* WorkbenchGoals;
          const files = yield* Files.WorkbenchFiles;
          const material = yield* files.stage({
            scope: { kind: "project", projectId: "project-1" },
            actor: { kind: "workbench-admin", userId: "desktop-bootstrap" },
            file: {
              name: "restricted.txt",
              mimeType: "text/plain",
              bytes: new TextEncoder().encode("privileged evidence"),
            },
          });
          const attached = {
            goal: "Use privileged evidence",
            requestId: "material-access",
            materialIds: [material.materialId],
          };
          expect(
            yield* goals.submit("project-1", "desktop-bootstrap", attached).pipe(Effect.flip),
          ).toMatchObject({
            status: 403,
            code: "scope_required",
          });
          expect(agents.calls).toEqual([]);
          const { taskId } = yield* goals.submit("project-1", "desktop-bootstrap", attached, {
            allowMaterials: true,
          });
          yield* goals.awaitIdle(taskId);
          const snapshot = yield* goals.get("project-1", taskId);
          const callCount = agents.calls.length;
          for (const input of [attached, { ...attached, materialIds: [] }]) {
            expect(
              yield* goals.submit("project-1", "desktop-bootstrap", input).pipe(Effect.flip),
            ).toMatchObject({
              status: 403,
              code: "scope_required",
            });
          }
          const followup = { text: "Explain the evidence", requestId: "text-followup" };
          expect(
            yield* goals
              .message("project-1", taskId, "desktop-bootstrap", followup)
              .pipe(Effect.flip),
          ).toMatchObject({ status: 403, code: "scope_required" });
          expect(
            yield* goals
              .message("project-1", taskId, "desktop-bootstrap", followup, {
                allowMaterials: false,
              })
              .pipe(Effect.flip),
          ).toMatchObject({ status: 403, code: "scope_required" });
          expect(yield* goals.get("project-1", taskId)).toEqual(snapshot);
          expect(agents.calls).toHaveLength(callCount);
          yield* goals.message("project-1", taskId, "one-time-token", followup, {
            allowMaterials: true,
          });
          yield* goals.awaitIdle(taskId);
          const replied = yield* goals.get("project-1", taskId);
          expect(replied.conversation?.find((entry) => entry.text === followup.text)?.actorId).toBe(
            "one-time-token",
          );
          expect(
            yield* goals
              .message("project-1", taskId, "desktop-bootstrap", followup)
              .pipe(Effect.flip),
          ).toMatchObject({ status: 403, code: "scope_required" });
          expect(yield* goals.get("project-1", taskId)).toEqual(replied);

          const textOnly = { goal: "Ask for evidence", requestId: "initially-text-only" };
          const textGoal = yield* goals.submit("project-1", "desktop-bootstrap", textOnly);
          yield* goals.awaitIdle(textGoal.taskId);
          const clarification = {
            text: "Attach evidence",
            requestId: "attach-evidence",
            materialIds: [material.materialId],
          };
          const beforeAttachment = yield* goals.get("project-1", textGoal.taskId);
          expect(
            yield* goals
              .message("project-1", textGoal.taskId, "desktop-bootstrap", clarification)
              .pipe(Effect.flip),
          ).toMatchObject({ status: 403, code: "scope_required" });
          expect(yield* goals.get("project-1", textGoal.taskId)).toEqual(beforeAttachment);
          yield* goals.message("project-1", textGoal.taskId, "desktop-bootstrap", clarification, {
            allowMaterials: true,
          });
          yield* goals.awaitIdle(textGoal.taskId);
          expect(
            yield* goals.submit("project-1", "desktop-bootstrap", textOnly).pipe(Effect.flip),
          ).toMatchObject({
            status: 403,
            code: "scope_required",
          });
          expect(
            yield* goals.submit("project-1", "desktop-bootstrap", textOnly, {
              allowMaterials: true,
            }),
          ).toEqual(textGoal);
        }),
      ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
    }),
);

it.effect("does not pair pending unprivileged text with files added during initial planning", () =>
  Effect.gen(function* () {
    const db = database();
    const startedPlan = yield* Deferred.make<void>();
    const releasePlan = yield* Deferred.make<void>();
    let plans = 0;
    const agents = scriptedAgents((input) =>
      Effect.gen(function* () {
        if (input.origin.step !== "plan") return "Authorized evidence result";
        plans++;
        if (plans === 1) {
          yield* Deferred.succeed(startedPlan, undefined);
          yield* Deferred.await(releasePlan);
          return { message: "Please provide evidence", needsInput: true, steps: [] };
        }
        return {
          message: "Use owner evidence",
          needsInput: false,
          steps: [plannedStep("research")],
        };
      }),
    );
    yield* withGoals(
      db,
      agents.service,
      Effect.gen(function* () {
        const goals = yield* WorkbenchGoals;
        const files = yield* Files.WorkbenchFiles;
        const { taskId } = yield* goals.submit("project-1", "admin", {
          goal: "Review the owner's evidence",
          requestId: "delayed-access",
        });
        yield* Deferred.await(startedPlan);
        expect(agents.calls[0]?.materials?.materialIds ?? []).toEqual([]);
        const unprivilegedText = "COLLABORATOR_WITHOUT_FILE_ACCESS";
        yield* goals.message("project-1", taskId, "collaborator", {
          text: unprivilegedText,
          requestId: "collaborator-text",
        });
        const material = yield* files.stage({
          scope: { kind: "project", projectId: "project-1" },
          actor: { kind: "workbench-admin", userId: "admin" },
          file: {
            name: "owner-evidence.txt",
            mimeType: "text/plain",
            bytes: new TextEncoder().encode("owner-only evidence"),
          },
        });
        const ownerText = "OWNER_AUTHORIZED_EVIDENCE";
        yield* goals.message(
          "project-1",
          taskId,
          "admin",
          { text: ownerText, requestId: "owner-file", materialIds: [material.materialId] },
          { allowMaterials: true },
        );
        yield* Deferred.succeed(releasePlan, undefined);
        yield* goals.awaitIdle(taskId);
        const withFiles = agents.calls.filter((input) =>
          input.materials?.materialIds.includes(material.materialId),
        );
        expect(withFiles.length).toBeGreaterThan(0);
        for (const input of withFiles) expect(input.prompt).not.toContain(unprivilegedText);
        expect(withFiles.find((input) => input.origin.step === "plan")?.prompt).toContain(
          ownerText,
        );
        expect(yield* goals.get("project-1", taskId)).toMatchObject({
          status: "completed",
          result: { text: "Authorized evidence result" },
        });
      }),
    ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
  }),
);

it.effect("rechecks goal ownership after file reservation races with a SQLite owner change", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped();
    const db = database(path.join(root, "files.sqlite"));
    const agents = scriptedAgents(() =>
      Effect.succeed({ message: "More evidence?", needsInput: true, steps: [] }),
    );
    yield* withGoals(
      db,
      agents.service,
      Effect.gen(function* () {
        const goals = yield* WorkbenchGoals;
        const files = yield* Files.WorkbenchFiles;
        const { taskId } = yield* goals.submit("project-1", "admin", {
          goal: "Wait for evidence",
          requestId: "ownership-race",
        });
        yield* goals.awaitIdle(taskId);
        const snapshot = yield* goals.get("project-1", taskId);
        const callCount = agents.calls.length;
        const material = yield* files.stage({
          scope: { kind: "project", projectId: "project-1" },
          actor: { kind: "workbench-admin", userId: "admin" },
          file: {
            name: "owner.txt",
            mimeType: "text/plain",
            bytes: new TextEncoder().encode("original owner's evidence"),
          },
        });
        db.exec(`CREATE TRIGGER transfer_goal_owner AFTER INSERT ON material_pins
          BEGIN
            UPDATE workbench_goals SET snapshot = json_set(snapshot, '$.actor', 'other')
            WHERE task_id = NEW.task_id AND request_id = 'ownership-race';
          END`);
        expect(
          yield* goals
            .message(
              "project-1",
              taskId,
              "admin",
              {
                text: "Use my evidence",
                requestId: "racing-message",
                materialIds: [material.materialId],
              },
              { allowMaterials: true },
            )
            .pipe(Effect.flip),
        ).toMatchObject({ status: 404, code: "not_found" });
        yield* goals.awaitIdle(taskId);
        expect(yield* goals.get("project-1", taskId)).toEqual(snapshot);
        expect(agents.calls).toHaveLength(callCount);
      }),
      root,
    ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "reserves immutable files before accepting goals or messages across a failed commit",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const filename = path.join(root, "reserved-goals.sqlite");
      const db = database(filename);
      const actor = { kind: "workbench-admin", userId: "admin" } as const;
      const agents = scriptedAgents(() =>
        Effect.succeed({ message: "Need more evidence", needsInput: true, steps: [] }),
      );
      const input = yield* withGoals(
        db,
        agents.service,
        Effect.gen(function* () {
          const files = yield* Files.WorkbenchFiles;
          const goals = yield* WorkbenchGoals;
          const stage = (name: string) =>
            files.stage({
              scope: { kind: "project", projectId: "project-1" },
              actor,
              file: { name, mimeType: "text/plain", bytes: new TextEncoder().encode(name) },
            });
          const brief = yield* stage("reserved.txt");
          const input = {
            goal: "Read reserved files",
            requestId: "reserved-goal",
            materialIds: [brief.materialId],
          };
          db.exec(
            "CREATE TRIGGER reject_goal BEFORE INSERT ON workbench_goals BEGIN SELECT RAISE(ABORT, 'interrupted goal commit'); END",
          );
          expect(
            yield* goals
              .submit("project-1", "admin", input, { allowMaterials: true })
              .pipe(Effect.flip),
          ).toMatchObject({ code: "storage_failed" });
          db.exec("DROP TRIGGER reject_goal");
          yield* files.remove({ projectId: "project-1", actor, materialId: brief.materialId });
          return input;
        }),
        root,
      );
      db.close();
      const reopened = new NodeSqlite.DatabaseSync(filename);
      yield* withGoals(
        reopened,
        agents.service,
        Effect.gen(function* () {
          const files = yield* Files.WorkbenchFiles;
          const goals = yield* WorkbenchGoals;
          const created = yield* goals.submit("project-1", "admin", input, {
            allowMaterials: true,
          });
          yield* goals.awaitIdle(created.taskId);
          const budget = yield* files.stage({
            scope: { kind: "project", projectId: "project-1" },
            actor,
            file: {
              name: "reserved-budget.txt",
              mimeType: "text/plain",
              bytes: new TextEncoder().encode("reserved-budget.txt"),
            },
          });
          const answer = {
            text: "Use this budget",
            requestId: "reserved-message",
            materialIds: [budget.materialId],
          };
          reopened.exec(
            "CREATE TRIGGER reject_message BEFORE UPDATE ON workbench_goals BEGIN SELECT RAISE(ABORT, 'interrupted message commit'); END",
          );
          expect(
            yield* goals
              .message("project-1", created.taskId, "admin", answer, { allowMaterials: true })
              .pipe(Effect.flip),
          ).toMatchObject({ code: "storage_failed" });
          reopened.exec("DROP TRIGGER reject_message");
          yield* files.remove({ projectId: "project-1", actor, materialId: budget.materialId });
          yield* goals.message("project-1", created.taskId, "admin", answer, {
            allowMaterials: true,
          });
          yield* goals.awaitIdle(created.taskId);
          const snapshot = yield* goals.get("project-1", created.taskId);
          expect(snapshot.materialIds).toEqual([...input.materialIds, budget.materialId]);
          for (const materialId of snapshot.materialIds ?? []) {
            const material = yield* files.read({
              projectId: "project-1",
              taskId: created.taskId,
              actor,
              materialId,
            });
            expect(new TextDecoder().decode(material.bytes)).toBe(material.name);
          }
          expect(
            yield* goals
              .message(
                "project-1",
                created.taskId,
                "other",
                {
                  text: "Reveal files",
                  requestId: "foreign-text",
                },
                { allowMaterials: true },
              )
              .pipe(Effect.flip),
          ).toMatchObject({ status: 404 });
        }),
        root,
      );
      reopened.close();
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("rejects foreign, missing, and excessive file receipts before recording agent work", () =>
  Effect.gen(function* () {
    const db = database();
    const agents = scriptedAgents(() =>
      Effect.succeed({ message: "More detail?", needsInput: true, steps: [] }),
    );
    yield* withGoals(
      db,
      agents.service,
      Effect.gen(function* () {
        const files = yield* Files.WorkbenchFiles;
        const goals = yield* WorkbenchGoals;
        const upload = (projectId: string, userId: string) =>
          files.stage({
            scope: { kind: "project", projectId },
            actor: { kind: "workbench-admin", userId },
            file: {
              name: "private.txt",
              mimeType: "text/plain",
              bytes: new TextEncoder().encode("private bytes"),
            },
          });
        const foreignProject = yield* upload("project-2", "admin");
        const foreignActor = yield* upload("project-1", "other");
        for (const materialId of [
          foreignProject.materialId,
          foreignActor.materialId,
          "wbmat-00000000-0000-0000-0000-000000000000",
        ]) {
          expect(
            yield* goals
              .submit(
                "project-1",
                "admin",
                {
                  goal: "Do not disclose private files",
                  requestId: "invalid-files",
                  materialIds: [materialId],
                },
                { allowMaterials: true },
              )
              .pipe(Effect.flip),
          ).toMatchObject({ status: 404 });
        }
        const own = yield* upload("project-1", "admin");
        expect(
          yield* goals
            .submit(
              "project-1",
              "admin",
              {
                goal: "Too many",
                requestId: "invalid-files",
                materialIds: Array.from({ length: 21 }, () => own.materialId),
              },
              { allowMaterials: true },
            )
            .pipe(Effect.flip),
        ).toMatchObject({ status: 422 });
        expect(agents.calls).toEqual([]);
        const { taskId } = yield* goals.submit(
          "project-1",
          "admin",
          {
            goal: "Use my file",
            requestId: "invalid-files",
            materialIds: [own.materialId],
          },
          { allowMaterials: true },
        );
        yield* goals.awaitIdle(taskId);
        const snapshot = yield* goals.get("project-1", taskId);
        expect(
          yield* goals
            .message(
              "project-1",
              taskId,
              "admin",
              {
                text: "Read another project's file",
                requestId: "foreign",
                materialIds: [foreignProject.materialId],
              },
              { allowMaterials: true },
            )
            .pipe(Effect.flip),
        ).toMatchObject({ status: 404 });
        expect(
          yield* goals
            .message(
              "project-1",
              taskId,
              "other",
              {
                text: "Borrow this task",
                requestId: "other",
                materialIds: [foreignActor.materialId],
              },
              { allowMaterials: true },
            )
            .pipe(Effect.flip),
        ).toMatchObject({ status: 404 });
        expect(yield* goals.get("project-1", taskId)).toEqual(snapshot);
      }),
    ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
  }),
);

it.live(
  "allows a T3 writer on the same event loop to release the database before recording a goal",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const folder = yield* fs.makeTempDirectoryScoped();
        const filename = path.join(folder, "state.sqlite");
        const db = database(filename);
        const other = new NodeSqlite.DatabaseSync(filename);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            other.close();
            db.close();
          }),
        );
        const agents = scriptedAgents(() => Effect.never);
        yield* withGoals(
          db,
          agents.service,
          Effect.gen(function* () {
            const goals = yield* WorkbenchGoals;
            other.exec("BEGIN IMMEDIATE");
            const pending = yield* Effect.forkScoped(
              goals.submit("project-1", "admin", {
                goal: "one goal",
                requestId: "busy",
              }),
              { startImmediately: true },
            );
            other.exec("COMMIT");
            const receipt = yield* Fiber.join(pending);
            expect(receipt.taskId).toBeTruthy();
          }),
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("keeps an independent review actionable while a failed leaf awaits retry", () =>
  Effect.gen(function* () {
    const db = database();
    db.prepare("UPDATE workbench_organization_revisions SET snapshot = ?").run(
      JSON.stringify({
        organization: {
          rootNodeId: "root",
          nodes: [
            node("root", []),
            {
              ...node("draft", ["root"]),
              reviewRules: [
                { id: "quality", taskType: "*", reviewerNodeId: "reviewer", required: true },
              ],
            },
            { ...node("reviewer", ["root"]), assignee: { kind: "person", personId: "owner" } },
          ],
        },
      }),
    );
    let fail = true;
    const agents = scriptedAgents((input) =>
      Effect.succeed(
        input.origin.step === "adjustment"
          ? { decision: "confirm", message: "Retry" }
          : input.origin.step === "plan"
            ? {
                message: "Draft report",
                needsInput: false,
                steps: [
                  { ...plannedStep("draft"), input: "Document the literal {customer_name}." },
                  { ...plannedStep("draft"), id: "independent" },
                ],
              }
            : input.origin.step === "draft" && fail
              ? null
              : "Verified report",
      ),
    );
    yield* withGoals(
      db,
      agents.service,
      Effect.gen(function* () {
        const goals = yield* WorkbenchGoals;
        const { taskId } = yield* goals.submit("project-1", "admin", {
          goal: "Report",
          requestId: "retry-review",
        });
        yield* goals.awaitIdle(taskId);
        const reviews = createWorkbenchReviewService({
          store: createWorkbenchReviewSqliteStore(db),
        });
        const [independent] = reviews.listOpenReviews();
        const reviewOperations = makeReviewOperations(reviews);
        const owner = { actorId: "owner" };
        expect(independent).toMatchObject({ attempt: 1 });
        expect(yield* goals.get("project-1", taskId)).toMatchObject({
          status: "failed",
          detail: {
            status: "failed",
            graph: {
              steps: expect.arrayContaining([
                expect.objectContaining({ id: "draft", attempt: 1, status: "failed" }),
                expect.objectContaining({ id: independent!.stepId, status: "waiting-review" }),
              ]),
            },
          },
        });
        expect(yield* reviewOperations.getTaskSnapshot(taskId, owner.actorId, true)).toMatchObject({
          actionableReviewCount: 1,
        });
        expect(yield* reviewOperations.getTaskSnapshot(taskId, "deputy", true)).toMatchObject({
          actionableReviewCount: 0,
        });
        expect(
          yield* reviewOperations.decideReview({ ...independent!, decision: "approve" }, owner),
        ).toMatchObject({ status: "approved" });
        yield* goals.wakePending;
        yield* goals.awaitIdle(taskId);
        expect(yield* goals.get("project-1", taskId)).toMatchObject({
          detail: {
            status: "failed",
            graph: {
              steps: expect.arrayContaining([
                expect.objectContaining({ id: independent!.stepId, attempt: 1, status: "done" }),
              ]),
            },
          },
        });
        fail = false;
        const failed = yield* goals.get("project-1", taskId);
        yield* goals.adjust(
          "project-1",
          taskId,
          "admin",
          {
            requestId: "retry",
            action: "redo",
            stepId: "draft",
            attempt: 1,
            nodeId: "draft",
            planVersionId: failed.execution!.workflowVersionId!,
            text: "Retry",
          },
          { allowMaterials: false },
        );
        yield* goals.awaitIdle(taskId);
        const [entry] = reviews.listOpenReviews();
        expect(entry, JSON.stringify(yield* goals.get("project-1", taskId))).toMatchObject({
          attempt: 2,
        });
        expect(reviews.getReviewHistory({ taskId, stepId: entry!.stepId })).toMatchObject([
          { attempt: 2, outputAttempts: { draft: 2 } },
        ]);
        expect(() =>
          reviews.decideReview(
            { ...entry!, attempt: 1, decision: "approve" },
            { actorId: "owner" },
          ),
        ).toThrow();
        reviews.decideReview(
          { ...entry!, decision: "approve", requestId: "approve-2" },
          { actorId: "owner" },
        );
        yield* goals.wakePending;
        yield* goals.awaitIdle(taskId);
        expect((yield* goals.get("project-1", taskId)).status).toBe("completed");
      }),
    ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
  }),
);

it.live(
  "routes execution clarification through the root and resumes only the waiting leaf after restart",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const folder = yield* fs.makeTempDirectoryScoped({ prefix: "t3-goal-clarification-" });
      const filename = path.join(folder, "statev2.sqlite");
      let db = database(filename);
      const agents = scriptedAgents((input) =>
        Effect.succeed(
          input.origin.step === "plan"
            ? {
                message: "Research and draft",
                needsInput: false,
                steps: [
                  plannedStep("research"),
                  plannedStep("draft"),
                  { ...plannedStep("draft", ["draft"]), id: "finish" },
                ],
              }
            : input.origin.step === "draft"
              ? input.prompt.includes("Budget is 42")
                ? { needsInput: false, text: "Draft using budget 42" }
                : { needsInput: true, text: "What is the budget?" }
              : input.origin.step === "clarification-answer"
                ? {
                    message: "Resuming draft",
                    answers: [{ stepId: "draft", input: "Budget is 42" }],
                  }
                : input.origin.step === "clarification"
                  ? "Please tell us the budget."
                  : input.origin.step === "research"
                    ? { needsInput: false, text: "Verified research" }
                    : "Formal conclusion",
        ),
      );
      const taskId = yield* withGoals(
        db,
        agents.service,
        Effect.gen(function* () {
          const goals = yield* WorkbenchGoals;
          const { taskId } = yield* goals.submit("project-1", "admin", {
            goal: "Budget report",
            requestId: "execution-question",
          });
          yield* goals.awaitIdle(taskId);
          expect(yield* goals.get("project-1", taskId)).toMatchObject({
            status: "waiting_input",
            result: null,
            steps: [
              { id: "research", status: "succeeded" },
              { id: "draft", status: "waiting_input", attempt: 1 },
              { id: "finish", status: "pending" },
            ],
            conversation: expect.arrayContaining([
              {
                id: expect.any(String),
                role: "assistant",
                actorId: "root",
                text: "Please tell us the budget.",
              },
            ]),
          });
          expect(
            agents.calls.some(
              (input) => input.origin.step === "finish" || input.origin.step === "synthesis",
            ),
          ).toBe(false);
          return taskId;
        }),
        folder,
      );
      db.close();
      db = new NodeSqlite.DatabaseSync(filename);
      yield* withGoals(
        db,
        agents.service,
        Effect.gen(function* () {
          const goals = yield* WorkbenchGoals;
          yield* goals.message("project-1", taskId, "admin", {
            text: "Budget is 42",
            requestId: "budget-answer",
          });
          yield* goals.awaitIdle(taskId);
          expect(yield* goals.get("project-1", taskId)).toMatchObject({
            status: "completed",
            steps: [
              { id: "research", attempt: 1 },
              { id: "draft", attempt: 1, output: "Draft using budget 42" },
              { id: "finish", status: "succeeded" },
            ],
          });
          expect(agents.calls.filter((input) => input.origin.step === "plan")).toHaveLength(1);
          expect(agents.calls.filter((input) => input.origin.step === "research")).toHaveLength(1);
          expect(agents.calls.find((input) => input.origin.step === "clarification")?.thread).toBe(
            "thread-plan",
          );
        }),
        folder,
      ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("asks execution questions even when an independent branch fails", () =>
  Effect.gen(function* () {
    const db = database();
    const agents = scriptedAgents((input) =>
      Effect.succeed(
        input.origin.step === "plan"
          ? {
              message: "Two branches",
              needsInput: false,
              steps: [plannedStep("research"), plannedStep("draft")],
            }
          : input.origin.step === "research"
            ? null
            : input.origin.step === "draft"
              ? { needsInput: true, text: "What is the budget?" }
              : "Please provide the budget. Research also needs retrying.",
      ),
    );
    yield* withGoals(
      db,
      agents.service,
      Effect.gen(function* () {
        const goals = yield* WorkbenchGoals;
        const { taskId } = yield* goals.submit("project-1", "admin", {
          goal: "Report",
          requestId: "mixed-blockers",
        });
        yield* goals.awaitIdle(taskId);
        expect(yield* goals.get("project-1", taskId)).toMatchObject({
          status: "waiting_input",
          result: null,
          steps: [{ status: "failed" }, { status: "waiting_input" }],
          conversation: expect.arrayContaining([
            expect.objectContaining({
              role: "assistant",
              actorId: "root",
              text: "Please provide the budget. Research also needs retrying.",
            }),
          ]),
        });
        expect(
          createWorkbenchReviewService({
            store: createWorkbenchReviewSqliteStore(db),
          }).listOpenReviews(),
        ).toEqual([]);
      }),
    ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
  }),
);

it.effect(
  "routes execution clarification through the root and resumes only the waiting leaf after restart",
  () =>
    Effect.gen(function* () {
      const db = database();
      const agents = scriptedAgents((input) =>
        Effect.succeed(
          input.origin.step === "plan"
            ? {
                message: "Research and draft",
                needsInput: false,
                steps: [
                  plannedStep("research"),
                  plannedStep("draft"),
                  { ...plannedStep("draft", ["draft"]), id: "finish" },
                ],
              }
            : input.origin.step === "draft"
              ? input.prompt.includes("Budget is 42")
                ? { needsInput: false, text: "Draft using budget 42" }
                : { needsInput: true, text: "What is the budget?" }
              : input.origin.step === "clarification-answer"
                ? {
                    message: "Resuming draft",
                    answers: [{ stepId: "draft", input: "Budget is 42" }],
                  }
                : input.origin.step === "clarification"
                  ? "Please tell us the budget."
                  : input.origin.step === "research"
                    ? { needsInput: false, text: "Verified research" }
                    : "Formal conclusion",
        ),
      );
      const taskId = yield* withGoals(
        db,
        agents.service,
        Effect.gen(function* () {
          const goals = yield* WorkbenchGoals;
          const { taskId } = yield* goals.submit("project-1", "admin", {
            goal: "Budget report",
            requestId: "execution-question",
          });
          yield* goals.awaitIdle(taskId);
          expect(yield* goals.get("project-1", taskId)).toMatchObject({
            status: "waiting_input",
            result: null,
            steps: [
              { id: "research", status: "succeeded" },
              { id: "draft", status: "waiting_input", attempt: 1 },
              { id: "finish", status: "pending" },
            ],
            conversation: expect.arrayContaining([
              {
                id: expect.any(String),
                role: "assistant",
                actorId: "root",
                text: "Please tell us the budget.",
              },
            ]),
          });
          expect(
            agents.calls.some(
              (input) => input.origin.step === "finish" || input.origin.step === "synthesis",
            ),
          ).toBe(false);
          return taskId;
        }),
      );
      yield* withGoals(
        db,
        agents.service,
        Effect.gen(function* () {
          const goals = yield* WorkbenchGoals;
          yield* goals.message("project-1", taskId, "admin", {
            text: "Budget is 42",
            requestId: "budget-answer",
          });
          yield* goals.awaitIdle(taskId);
          const final = yield* goals.get("project-1", taskId);
          expect(final, final.message ?? undefined).toMatchObject({
            status: "completed",
            steps: [
              { id: "research", attempt: 1 },
              { id: "draft", attempt: 1, output: "Draft using budget 42" },
              { id: "finish", status: "succeeded" },
            ],
          });
          expect(agents.calls.filter((input) => input.origin.step === "plan")).toHaveLength(1);
          expect(agents.calls.filter((input) => input.origin.step === "research")).toHaveLength(1);
          expect(agents.calls.find((input) => input.origin.step === "clarification")?.thread).toBe(
            "thread-plan",
          );
        }),
      ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
    }),
);

it.effect("ends an idle clarification run before deleting the task", () =>
  Effect.gen(function* () {
    const db = database();
    const agents = scriptedAgents(() =>
      Effect.succeed({ message: "Please provide the audience", needsInput: true, steps: [] }),
    );
    yield* withGoals(
      db,
      agents.service,
      Effect.gen(function* () {
        const goals = yield* WorkbenchGoals;
        const workflows = yield* Workflows.Workflows;
        const { taskId } = yield* goals.submit("project-1", "admin", {
          goal: "Draft a report",
          requestId: "delete-waiting",
        });
        yield* goals.awaitIdle(taskId);
        const task = yield* goals.get("project-1", taskId);
        expect(task.status).toBe("waiting_input");
        expect(yield* goals.cancelWaiting("other-project", taskId)).toBe(false);
        expect(yield* goals.cancelWaiting("project-1", taskId)).toBe(true);
        expect((yield* workflows.get(task.execution!.runId!)).run.status).toBe("cancelled");
        expect(yield* goals.get("project-1", taskId)).toMatchObject({
          status: "cancelled",
          conversation: expect.arrayContaining([
            expect.objectContaining({ text: "Please provide the audience" }),
          ]),
        });
      }),
    ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
  }),
);

it.effect(
  "recovers a JSON plan reply with an extra annotation and rejects invalid dependencies",
  () =>
    Effect.gen(function* () {
      const db = database();
      const scripted = scriptedAgents(() => Effect.succeed("Verified output"));
      const agents = WorkflowAgents.of({
        ...scripted.service,
        result: (turn) => {
          if (!turn.turnId.includes("/plan/")) return scripted.service.result(turn);
          const dependsOn = scripted.calls
            .find((call) => call.key === turn.turnId)
            ?.title.endsWith("Invalid plan")
            ? ["missing"]
            : [];
          return Effect.succeed({
            ending: "completed" as const,
            detail: "",
            reply: JSON.stringify({
              message: "Draft",
              needsInput: false,
              steps: [{ ...plannedStep("draft", dependsOn), dependsOn_note: null }],
            }),
          });
        },
      });
      yield* withGoals(
        db,
        agents,
        Effect.gen(function* () {
          const goals = yield* WorkbenchGoals;
          const first = yield* goals.submit("project-1", "admin", {
            goal: "Valid plan",
            requestId: "extra-plan-field",
          });
          yield* goals.awaitIdle(first.taskId);
          expect(yield* goals.get("project-1", first.taskId)).toMatchObject({
            status: "completed",
            rootRoleName: "root",
          });
          const pinned = yield* goals.pinnedPlan("project-1", first.taskId);
          expect(pinned.steps[0]).not.toHaveProperty("dependsOn_note");
          const second = yield* goals.submit("project-1", "admin", {
            goal: "Invalid plan",
            requestId: "bad-plan-dependency",
          });
          yield* goals.awaitIdle(second.taskId);
          expect(yield* goals.get("project-1", second.taskId)).toMatchObject({
            status: "failed",
            steps: [],
          });
          expect(scripted.calls.filter((call) => call.origin.step === "draft")).toHaveLength(1);
        }),
      ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
    }),
);

it.effect("pins an immutable business plan and a real versioned T3 executor run", () =>
  Effect.gen(function* () {
    const db = database();
    const agents = scriptedAgents((input) =>
      Effect.succeed(
        input.origin.step === "plan"
          ? { message: "Draft", needsInput: false, steps: [plannedStep("draft")] }
          : "Verified output",
      ),
    );
    yield* withGoals(
      db,
      agents.service,
      Effect.gen(function* () {
        const goals = yield* WorkbenchGoals;
        const { taskId } = yield* goals.submit("project-1", "admin", {
          goal: "Report",
          requestId: "pinned-run",
        });
        yield* goals.awaitIdle(taskId);
        const snapshot = yield* goals.get("project-1", taskId);
        expect(snapshot).toMatchObject({
          execution: {
            workflowVersionId: expect.any(String),
            executorName: "workbench-root-goal",
            executorVersion: 1,
            runId: expect.any(String),
          },
        });
        const available = yield* Effect.serviceOption(Workflows.Workflows);
        expect(Option.isSome(available)).toBe(true);
        if (Option.isNone(available)) return;
        const run = yield* available.value.get(snapshot.execution!.runId!);
        expect(run.run).toMatchObject({
          workflow: "workbench-root-goal",
          version: 1,
          status: "completed",
        });
        expect(run.steps.some((entry) => entry.name.includes("leaf/draft"))).toBe(true);
        expect(
          agents.calls.every(
            (input) =>
              input.origin.runId === run.run.runId && input.origin.workflow === GOAL_EXECUTOR_NAME,
          ),
        ).toBe(true);
      }),
    ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
  }),
);

it.effect.each(["starting", "plan", "leaves", "blocker"] as const)(
  "cancels native turns during %s and keeps the task terminal after restart",
  (stage) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped();
      const filename = path.join(directory, "workbench.sqlite");
      const ready = yield* Deferred.make<string>();
      const releaseStart = yield* Deferred.make<void>();
      const stoppedAtStart = yield* Deferred.make<void>();
      const blocked = new Map<string, Deferred.Deferred<void>>();
      const interrupted: Array<Parameters<WorkflowAgents["Service"]["interrupt"]>[0]> = [];
      const agents = scriptedAgents(() =>
        Effect.succeed({
          message: "Plan",
          needsInput: false,
          steps: stage === "blocker" ? [] : [plannedStep("draft"), plannedStep("research")],
        }),
      );
      const service = WorkflowAgents.of({
        ...agents.service,
        start: (input) =>
          stage === "starting"
            ? Deferred.succeed(ready, input.origin.runId).pipe(
                Effect.andThen(Deferred.await(releaseStart)),
                Effect.andThen(agents.service.start(input)),
              )
            : agents.service.start(input),
        result: (turn) => {
          if (stage === "starting")
            return Deferred.await(stoppedAtStart).pipe(
              Effect.as({ ending: "stopped", detail: "Cancelled", reply: "" } as const),
            );
          if (
            (stage === "leaves" && turn.threadId === "thread-plan") ||
            (stage === "blocker" && agents.calls[0]?.key === turn.turnId)
          )
            return agents.service.result(turn);
          return Effect.gen(function* () {
            const stopped = yield* Deferred.make<void>();
            blocked.set(turn.turnId, stopped);
            if (blocked.size === (stage === "leaves" ? 2 : 1)) {
              yield* Deferred.succeed(ready, agents.calls[0]!.origin.runId);
            }
            yield* Deferred.await(stopped);
            return { ending: "stopped", detail: "Cancelled", reply: "" } as const;
          });
        },
        interrupt: (target) =>
          Effect.gen(function* () {
            interrupted.push(target);
            if (stage === "starting") yield* Deferred.succeed(stoppedAtStart, undefined);
            const stopped = blocked.get(target.turnId!);
            if (stopped) yield* Deferred.succeed(stopped, undefined);
            return "stopped" as const;
          }),
      });
      const submit = { goal: "Report", requestId: `cancel-${stage}` };
      const db = database(filename);
      const cancelled = yield* withGoals(
        db,
        service,
        Effect.gen(function* () {
          const goals = yield* WorkbenchGoals;
          const workflows = yield* Workflows.Workflows;
          const { taskId } = yield* goals.submit("project-1", "admin", submit);
          const runId = yield* Deferred.await(ready);
          const beforeCancel = yield* goals.get("project-1", taskId);
          if (stage === "blocker") expect(beforeCancel.status).toBe("failed");
          expect(yield* goals.cancelWaiting("project-1", taskId)).toBe(false);
          if (stage === "starting") {
            const cancelling = yield* Effect.forkChild(workflows.cancel(runId));
            yield* workflows.waitFor(runId, (run) => run.status === "cancelled");
            yield* Deferred.succeed(releaseStart, undefined);
            yield* Fiber.join(cancelling);
          } else {
            yield* workflows.cancel(runId);
          }
          expect(interrupted.map(({ threadId }) => threadId).sort()).toEqual(
            stage === "leaves" ? ["thread-draft", "thread-research"] : ["thread-plan"],
          );
          expect(new Set(interrupted.map(({ turnId }) => turnId))).toEqual(
            stage === "starting" ? new Set([agents.calls[0]?.key]) : new Set(blocked.keys()),
          );
          yield* goals.awaitIdle(taskId);
          expect(yield* workflows.get(runId)).toMatchObject({ run: { status: "cancelled" } });
          expect(yield* goals.get("project-1", taskId)).toMatchObject({
            status: "cancelled",
            result: null,
            execution: { runId },
            steps:
              stage === "leaves"
                ? [
                    expect.objectContaining({ id: "draft", status: "cancelled" }),
                    expect.objectContaining({ id: "research", status: "cancelled" }),
                  ]
                : [],
          });
          if (stage === "blocker") {
            const notices = db
              .prepare(`SELECT snapshot FROM workbench_project_chat_messages
              WHERE json_extract(snapshot, '$.taskId') = ? AND json_extract(snapshot, '$.kind') = 'blocked'`)
              .all(taskId);
            expect(notices.map(({ snapshot }) => JSON.parse(String(snapshot)))).toEqual([
              expect.objectContaining({ actorId: "workbench", text: beforeCancel.message }),
            ]);
          }
          return { taskId, runId, calls: agents.calls.length };
        }).pipe(
          Effect.ensuring(
            Effect.gen(function* () {
              yield* Deferred.succeed(releaseStart, undefined);
              yield* Deferred.succeed(stoppedAtStart, undefined);
              yield* Effect.forEach(blocked.values(), (stop) => Deferred.succeed(stop, undefined), {
                discard: true,
              });
            }),
          ),
        ),
      ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
      const reopened = new NodeSqlite.DatabaseSync(filename);
      yield* withGoals(
        reopened,
        service,
        Effect.gen(function* () {
          const goals = yield* WorkbenchGoals;
          const workflows = yield* Workflows.Workflows;
          yield* goals.awaitIdle(cancelled.taskId);
          expect(yield* goals.submit("project-1", "admin", submit)).toEqual({
            taskId: cancelled.taskId,
          });
          yield* goals.awaitIdle(cancelled.taskId);
          expect(yield* goals.get("project-1", cancelled.taskId)).toMatchObject({
            status: "cancelled",
            execution: { runId: cancelled.runId },
            result: null,
          });
          expect(
            yield* goals
              .message("project-1", cancelled.taskId, "admin", {
                text: "Continue",
                requestId: "after-cancellation",
              })
              .pipe(Effect.flip),
          ).toMatchObject({ status: 409, code: "goal_cancelled" });
          expect(agents.calls).toHaveLength(cancelled.calls);
          expect((yield* workflows.list()).map(({ runId }) => runId)).toEqual([cancelled.runId]);
        }),
      ).pipe(Effect.ensuring(Effect.sync(() => reopened.close())));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("rejects unpinned, forged and mismatched executor starts", () =>
  Effect.gen(function* () {
    const db = database();
    const agents = scriptedAgents(() =>
      Effect.succeed({ message: "Which period?", needsInput: true, steps: [] }),
    );
    yield* withGoals(
      db,
      agents.service,
      Effect.gen(function* () {
        const goals = yield* WorkbenchGoals;
        const workflows = yield* Workflows.Workflows;
        const { taskId } = yield* goals.submit("project-1", "admin", {
          goal: "Report",
          requestId: "guarded",
        });
        yield* goals.awaitIdle(taskId);
        const key = `workbench-goal/${taskId}`;
        const payload = { taskId, projectId: "project-1", ownerId: "admin", key };
        for (const options of [
          { idempotencyKey: key },
          { idempotencyKey: key, version: 2 },
          { idempotencyKey: "other", version: 1 },
        ]) {
          expect(
            (yield* Effect.exit(workflows.start(GOAL_EXECUTOR_NAME, payload, options)))._tag,
          ).toBe("Failure");
        }
        expect(
          (yield* Effect.exit(
            workflows.start(
              GOAL_EXECUTOR_NAME,
              { ...payload, ownerId: "intruder" },
              { idempotencyKey: key, version: 1 },
            ),
          ))._tag,
        ).toBe("Failure");
        expect((yield* workflows.list()).map((run) => run.version)).toEqual([1]);
        expect(agents.calls).toHaveLength(1);
      }),
    ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
  }),
);

it.effect("fails closed when the registered immutable business plan is missing or changed", () =>
  Effect.gen(function* () {
    for (const mutation of [
      "DELETE FROM workbench_goal_versions",
      "UPDATE workbench_goal_versions SET snapshot = '{}'",
      "UPDATE workbench_goals SET snapshot = json_set(snapshot, '$.steps[0].input', 'Changed input')",
      "UPDATE workbench_goal_versions SET snapshot = replace(snapshot, 'Work on draft', 'Changed input'); UPDATE workbench_goals SET snapshot = replace(snapshot, 'Work on draft', 'Changed input')",
    ]) {
      const db = database();
      const agents = scriptedAgents((input) =>
        Effect.succeed(
          input.origin.step === "plan"
            ? { message: "Draft", needsInput: false, steps: [plannedStep("draft")] }
            : input.origin.step === "draft"
              ? { needsInput: true, text: "Which budget?" }
              : input.origin.step === "clarification-answer"
                ? { message: "Resuming", answers: [{ stepId: "draft", input: "Budget 42" }] }
                : "Which budget?",
        ),
      );
      yield* withGoals(
        db,
        agents.service,
        Effect.gen(function* () {
          const goals = yield* WorkbenchGoals;
          const { taskId } = yield* goals.submit("project-1", "admin", {
            goal: "Report",
            requestId: "immutable",
          });
          yield* goals.awaitIdle(taskId);
          const calls = agents.calls.length;
          db.exec(mutation);
          yield* goals.message("project-1", taskId, "admin", {
            text: "Budget 42",
            requestId: "answer",
          });
          yield* goals.awaitIdle(taskId);
          expect(yield* goals.get("project-1", taskId)).toMatchObject({
            status: "failed",
            result: null,
          });
          expect(agents.calls).toHaveLength(calls);
        }),
      ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
    }
  }),
);

it.effect("does not substitute the newest executor when the pinned version is unavailable", () =>
  Effect.gen(function* () {
    const db = database();
    const agents = scriptedAgents(() => Effect.succeed("Must not start"));
    yield* withGoals(
      db,
      agents.service,
      Effect.gen(function* () {
        const goals = yield* WorkbenchGoals;
        const workflows = yield* Workflows.Workflows;
        const { taskId } = yield* goals.submit("project-1", "admin", {
          goal: "Report",
          requestId: "unavailable",
        });
        yield* goals.awaitIdle(taskId);
        expect(yield* goals.get("project-1", taskId)).toMatchObject({
          status: "failed",
          execution: { executorVersion: 1 },
        });
        expect(yield* workflows.list()).toEqual([]);
        expect(agents.calls).toHaveLength(0);
      }),
      undefined,
      providers,
      [2],
    ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
  }),
);

it("commits the exact executor start intent with the goal before any T3 start", () => {
  const db = database();
  try {
    const state = openGoalStore(db).create(
      "project-1",
      "admin",
      {
        goal: "Report",
        requestId: "transactional-start",
      },
      (goal) => expect(goal.materialIds ?? []).toEqual([]),
    );
    const key = `workbench-goal/${state.taskId}`;
    expect(state.runIntents).toEqual({
      [key]: { key, taskId: state.taskId, projectId: "project-1", ownerId: "admin" },
    });
    expect(state.execution).toEqual({ executorName: GOAL_EXECUTOR_NAME, executorVersion: 1 });
  } finally {
    db.close();
  }
});

it("drops internal delivery blocks from the public step projection", () => {
  const step = {
    id: "leaf",
    nodeId: "research",
    input: "work",
    dependsOn: [],
    expectedOutput: "output",
    taskType: "leaf",
    status: "succeeded",
    attempt: 1,
    blocks: [{ id: "body", markdown: "internal body" }],
  } as unknown as GoalState["steps"][number];
  const projected = GoalExecution.projectGoalSteps([step], undefined);
  expect(projected).toEqual([
    {
      id: "leaf",
      nodeId: "research",
      input: "work",
      dependsOn: [],
      expectedOutput: "output",
      taskType: "leaf",
      status: "succeeded",
      attempt: 1,
    },
  ]);
  expect(projected[0]).not.toHaveProperty("blocks");
});

it("keeps ended rounds with the same plan version distinct by durable lineage", () => {
  const shared = { planVersionId: "goal-plan/same" };
  const first = GoalExecution.archivedRoundId(
    "task-1",
    shared.planVersionId,
    undefined,
    "workbench-goal/task-1/replan-round/first",
  );
  const second = GoalExecution.archivedRoundId(
    "task-1",
    shared.planVersionId,
    undefined,
    "workbench-goal/task-1/replan-round/second",
  );
  expect(first).not.toBe(second);
  // Stable for the same lineage, so a restart reads back the same round row.
  expect(
    GoalExecution.archivedRoundId(
      "task-1",
      shared.planVersionId,
      undefined,
      "workbench-goal/task-1/replan-round/first",
    ),
  ).toBe(first);
});

it("keeps archived sign-offs bound to the frozen gate attempt", () => {
  const reviews = {
    task: { taskId: "task-1", steps: [] },
    stepRuns: {},
    reviews: [
      {
        taskId: "task-1",
        stepId: "review/research/quality",
        attempt: 1,
        status: "approved",
        assignedReviewerId: "seat",
        decidedByActorId: "old-signer",
        decidedAt: "2026-01-01T00:00:00.000Z",
      },
      {
        taskId: "task-1",
        stepId: "review/research/quality",
        attempt: 2,
        status: "approved",
        assignedReviewerId: "seat",
        decidedByActorId: "new-signer",
        decidedAt: "2026-01-02T00:00:00.000Z",
      },
    ],
    version: 2,
  } as unknown as WorkbenchTaskReviewState;
  const snapshot = {
    detail: {
      attemptEvidence: [{ stepId: "review/research/quality", attempt: 1, activities: [] }],
    },
  } as unknown as WorkbenchGoalDetail;
  // Only the frozen attempt's signer is exposed; the live signer at attempt 2 is not.
  expect(GoalExecution.archivedSignOffs(reviews, snapshot)).toEqual([
    {
      stepId: "review/research/quality",
      attempt: 1,
      status: "approved",
      reviewerId: "old-signer",
      decidedAt: "2026-01-01T00:00:00.000Z",
    },
  ]);
  expect(GoalExecution.archivedSignOffs(reviews, {})).toEqual([]);
});

it("keeps the first frozen round snapshot when an archive is replayed", () => {
  const db = database();
  try {
    const store = openGoalStore(db);
    const state = store.create(
      "project-1",
      "admin",
      { goal: "Report", requestId: "round-insert-only" },
      () => {},
    );
    const frozen = (message: string): WorkbenchGoalDetail => ({
      taskId: state.taskId,
      goal: "Report",
      status: "completed",
      message,
      result: null,
      steps: [],
    });
    store.saveRoundSnapshot(state.taskId, "round-1", frozen("first"));
    store.saveRoundSnapshot(state.taskId, "round-1", frozen("replayed"));
    expect(store.roundSnapshot(state.taskId, "round-1")).toMatchObject({ message: "first" });
  } finally {
    db.close();
  }
});

it.effect(
  "independent leaves start concurrently and a failed branch retries without rerunning valid outputs",
  () =>
    Effect.gen(function* () {
      const db = database();
      const bothStarted = Deferred.makeUnsafe<void>();
      let started = 0;
      let failDraft = true;
      const agents = scriptedAgents((input) =>
        Effect.gen(function* () {
          if (input.origin.step === "adjustment")
            return { decision: "confirm", message: "Retry the failed branch." };
          if (input.origin.step === "plan")
            return {
              message: "Parallel research and draft",
              needsInput: false,
              steps: [plannedStep("research"), plannedStep("draft")],
            };
          if (["research", "draft"].includes(input.origin.step)) {
            started++;
            if (started === 2) yield* Deferred.succeed(bothStarted, undefined);
            yield* Deferred.await(bothStarted);
            return input.origin.step === "draft" && failDraft
              ? null
              : `${input.origin.step} evidence`;
          }
          return "A root-written conclusion";
        }),
      );
      const nativeReply = "I will retry the failed branch.";
      yield* withGoals(
        db,
        WorkflowAgents.of({
          ...agents.service,
          result: (turn) =>
            turn.turnId.includes("/message/")
              ? Effect.succeed({ ending: "completed" as const, detail: "", reply: nativeReply })
              : agents.service.result(turn),
        }),
        Effect.gen(function* () {
          const goals = yield* WorkbenchGoals;
          const { taskId } = yield* goals.submit("project-1", "admin", {
            goal: "Hiring report",
            requestId: "parallel",
          });
          yield* goals.awaitIdle(taskId);
          const failed = yield* goals.get("project-1", taskId);
          expect(failed.status).toBe("failed");
          expect(failed.result).toBeNull();
          const workflows = yield* Workflows.Workflows;
          const firstRunId = failed.execution!.runId!;
          const stopped = (yield* workflows.get(firstRunId)).run;
          expect(stopped.status).toBe("stopped");
          expect(stopped.endedAt).not.toBeNull();
          expect(yield* workflows.questions).toEqual([]);
          failDraft = false;
          db.prepare(
            "UPDATE workbench_projects SET team_id = NULL, work_directory = NULL WHERE id = ?",
          ).run("project-1");
          const retry = {
            requestId: "retry",
            action: "redo" as const,
            stepId: "draft",
            attempt: 1,
            nodeId: "draft",
            planVersionId: failed.execution!.workflowVersionId!,
            text: "Retry the failed branch",
          };
          const receipt = yield* goals.adjust("project-1", taskId, "admin", retry, {
            allowMaterials: false,
          });
          yield* goals.awaitIdle(taskId);
          expect(
            yield* goals.adjust("project-1", taskId, "admin", retry, { allowMaterials: false }),
          ).toEqual(receipt);
          yield* goals.awaitIdle(taskId);
          expect(yield* workflows.list()).toHaveLength(2);
          const recovered = yield* goals.get("project-1", taskId);
          expect(recovered.status).toBe("completed");
          expect(recovered.execution?.runId).not.toBe(firstRunId);
          expect((yield* workflows.get(recovered.execution!.runId!)).run.status).toBe("completed");
          yield* goals.message("project-1", taskId, "admin", {
            text: "Retry the failed branch",
            requestId: "followup",
          });
          yield* goals.awaitIdle(taskId);
          const completed = yield* goals.get("project-1", taskId);
          expect(completed.status).toBe("completed");
          expect(completed.steps).toMatchObject([
            { id: "research", attempt: 1 },
            { id: "draft", attempt: 2 },
          ]);
          expect(completed.conversation).toContainEqual(
            expect.objectContaining({ role: "assistant", text: nativeReply }),
          );
          expect(agents.calls.filter((item) => item.origin.step === "research")).toHaveLength(1);
          expect(
            agents.calls
              .filter((item) => item.origin.step === "message")
              .every((item) => item.thread === "thread-plan"),
          ).toBe(true);
        }),
      ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
    }),
);

it.live(
  "recovers an interrupted durable leaf turn after closing and reopening the real database",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const folder = yield* fs.makeTempDirectoryScoped({ prefix: "t3-goal-restart-" });
        const filename = path.join(folder, "statev2.sqlite");
        let db = database(filename);
        let taskId = "";
        let materialId = "";
        let interrupted = true;
        let identity: import("@t3tools/contracts").WorkbenchGoalSnapshot["execution"];
        const startedDraft = Deferred.makeUnsafe<void>();
        const agents = scriptedAgents((input) =>
          Effect.gen(function* () {
            if (input.origin.step === "plan")
              return {
                message: "Research then draft",
                needsInput: false,
                steps: [plannedStep("research"), plannedStep("draft", ["research"])],
              };
            if (input.origin.step === "draft" && interrupted) {
              yield* Deferred.succeed(startedDraft, undefined);
              return yield* Effect.never;
            }
            return `${input.origin.step} durable output`;
          }),
        );
        yield* withGoals(
          db,
          agents.service,
          Effect.gen(function* () {
            const goals = yield* WorkbenchGoals;
            const files = yield* Files.WorkbenchFiles;
            const actor = { kind: "workbench-admin", userId: "admin" } as const;
            materialId = (yield* files.stage({
              scope: { kind: "project", projectId: "project-1" },
              actor,
              file: {
                name: "recovery.txt",
                mimeType: "text/plain",
                bytes: new TextEncoder().encode("durable attachment evidence"),
              },
            })).materialId;
            taskId = (yield* goals.submit(
              "project-1",
              "admin",
              {
                goal: "Recovery report",
                requestId: "restart",
                materialIds: [materialId],
              },
              { allowMaterials: true },
            )).taskId;
            yield* Deferred.await(startedDraft);
            identity = (yield* goals.get("project-1", taskId)).execution;
            yield* files.remove({ projectId: "project-1", actor, materialId });
          }),
          folder,
        );
        db.close();
        db = new NodeSqlite.DatabaseSync(filename);
        interrupted = false;
        yield* withGoals(
          db,
          agents.service,
          Effect.gen(function* () {
            const goals = yield* WorkbenchGoals;
            yield* goals.awaitIdle(taskId);
            expect((yield* goals.get("project-1", taskId)).execution).toEqual(identity);
            expect(yield* goals.get("project-1", taskId)).toMatchObject({
              status: "completed",
              result: { text: "synthesis durable output" },
            });
            expect(agents.calls.filter((item) => item.origin.step === "plan")).toHaveLength(1);
            expect(agents.calls.filter((item) => item.origin.step === "research")).toHaveLength(1);
            expect(agents.calls.filter((item) => item.origin.step === "draft")).toHaveLength(1);
            expect(
              agents.calls.every((item) => item.materials?.materialIds[0] === materialId),
            ).toBe(true);
            const files = yield* Files.WorkbenchFiles;
            const recovered = yield* files.read({
              projectId: "project-1",
              taskId,
              actor: { kind: "workbench-admin", userId: "admin" },
              materialId,
            });
            expect(new TextDecoder().decode(recovered.bytes)).toBe("durable attachment evidence");
            expect(
              yield* goals.submit(
                "project-1",
                "admin",
                {
                  goal: "Recovery report",
                  requestId: "restart",
                  materialIds: [materialId],
                },
                { allowMaterials: true },
              ),
            ).toEqual({ taskId });
          }),
          folder,
        ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.live.each(["failed turn", "unreadable turn"] as const)(
  "recovers a completed goal follow-up after a %s and an interrupted restart",
  (failure) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const folder = yield* fs.makeTempDirectoryScoped();
        const filename = path.join(folder, "state.sqlite");
        const db = yield* Effect.acquireRelease(
          Effect.sync(() => database(filename)),
          (connection) => Effect.sync(() => connection.close()),
        );
        const resumed = yield* Deferred.make<void>();
        const replying = yield* Deferred.make<void>();
        const releaseReply = yield* Deferred.make<void>();
        let phase: "fail" | "interrupt" | "recover" = "fail";
        const scripted = scriptedAgents((input) =>
          Effect.succeed(
            input.origin.step === "plan"
              ? { message: "Draft", needsInput: false, steps: [plannedStep("draft")] }
              : `${input.origin.step} output`,
          ),
        );
        const reads: string[] = [];
        const agents = WorkflowAgents.of({
          ...scripted.service,
          result: (turn) =>
            Effect.gen(function* () {
              if (!turn.turnId.includes("/message/")) return yield* scripted.service.result(turn);
              reads.push(turn.turnId);
              if (phase === "fail") {
                if (failure === "unreadable turn")
                  return yield* new WorkflowAgentError({ reason: "Fixture result unavailable" });
                return { ending: "failed" as const, detail: "", reply: "" };
              }
              if (phase === "interrupt") {
                yield* Deferred.succeed(resumed, undefined);
                return yield* Effect.never;
              }
              const request = scripted.calls.find((call) => call.key === turn.turnId);
              const firstReply = request?.prompt.endsWith("Explain the conclusion");
              if (firstReply) {
                yield* Deferred.succeed(replying, undefined);
                yield* Deferred.await(releaseReply);
              }
              return {
                ending: "completed" as const,
                detail: "",
                reply: firstReply ? "Follow-up one" : "Follow-up two",
              };
            }),
        });
        const first = { requestId: "first", text: "Explain the conclusion" };
        const second = { requestId: "second", text: "Summarize it" };
        const { taskId, formal } = yield* withGoals(
          db,
          agents,
          Effect.gen(function* () {
            const goals = yield* WorkbenchGoals;
            const { taskId } = yield* goals.submit("project-1", "admin", {
              requestId: "formal-goal",
              goal: "Write a report",
            });
            yield* goals.awaitIdle(taskId);
            const formal = yield* goals.get("project-1", taskId);
            expect(formal.result?.text).toBe("synthesis output");
            yield* goals.message("project-1", taskId, "admin", first);
            yield* goals.awaitIdle(taskId);
            expect(yield* goals.get("project-1", taskId)).toMatchObject({
              status: "completed",
              result: formal.result,
              replyPending: true,
            });
            return { taskId, formal };
          }),
          folder,
        );
        phase = "interrupt";
        yield* withGoals(
          db,
          agents,
          Effect.gen(function* () {
            const goals = yield* WorkbenchGoals;
            yield* Effect.raceFirst(
              Deferred.await(resumed),
              goals.awaitIdle(taskId).pipe(
                Effect.andThen(Deferred.isDone(resumed)),
                Effect.tap((started) => Effect.sync(() => expect(started).toBe(true))),
              ),
            );
            yield* goals.message("project-1", taskId, "admin", first);
          }),
          folder,
        );
        phase = "recover";
        yield* withGoals(
          db,
          agents,
          Effect.gen(function* () {
            const goals = yield* WorkbenchGoals;
            yield* Effect.raceFirst(
              Deferred.await(replying),
              goals.awaitIdle(taskId).pipe(
                Effect.andThen(Deferred.isDone(replying)),
                Effect.tap((started) => Effect.sync(() => expect(started).toBe(true))),
              ),
            );
            yield* Effect.all(
              [
                goals.message("project-1", taskId, "admin", first),
                goals.message("project-1", taskId, "admin", second),
              ],
              { concurrency: "unbounded" },
            );
            yield* Deferred.succeed(releaseReply, undefined);
            yield* goals.awaitIdle(taskId);
            const recovered = yield* goals.get("project-1", taskId);
            expect(recovered.status).toBe("completed");
            expect(recovered.result).toEqual(formal.result);
            expect(recovered.steps).toEqual(formal.steps);
            expect(recovered.replyPending).toBeUndefined();
            expect(recovered.conversation?.slice(formal.conversation?.length)).toEqual([
              expect.objectContaining({ id: "user/first" }),
              expect.objectContaining({ id: "user/second" }),
              expect.objectContaining({ id: "reply/first", text: "Follow-up one" }),
              expect.objectContaining({ id: "reply/second", text: "Follow-up two" }),
            ]);
            yield* goals.message("project-1", taskId, "admin", first);
            yield* goals.wakePending;
            yield* goals.awaitIdle(taskId);
            expect(yield* goals.get("project-1", taskId)).toEqual(recovered);
          }),
          folder,
        );
        expect(reads).toHaveLength(4);
        expect(reads[1]).toBe(reads[2]);
        expect(reads[2]).not.toBe(reads[3]);
        if (failure === "failed turn") expect(reads[0]).not.toBe(reads[1]);
        else expect(reads[0]).toBe(reads[1]);
        expect(scripted.calls.filter((input) => input.origin.step === "message")).toHaveLength(
          failure === "failed turn" ? 3 : 2,
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("cancels only the follow-up and preserves the completed goal across restart", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped();
    const filename = path.join(directory, "workbench.sqlite");
    const ready = yield* Deferred.make<string>();
    const stopped = yield* Deferred.make<void>();
    let blockFollowup = true;
    const interrupted: Array<Parameters<WorkflowAgents["Service"]["interrupt"]>[0]> = [];
    const agents = scriptedAgents((input) =>
      Effect.gen(function* () {
        if (input.origin.step === "plan")
          return { message: "Draft", needsInput: false, steps: [plannedStep("draft")] };
        if (input.origin.step === "message" && blockFollowup) {
          yield* Deferred.succeed(ready, input.origin.runId);
          yield* Deferred.await(stopped);
          return null;
        }
        return `${input.origin.step} output`;
      }),
    );
    const service = WorkflowAgents.of({
      ...agents.service,
      interrupt: (target) =>
        Effect.gen(function* () {
          interrupted.push(target);
          yield* Deferred.succeed(stopped, undefined);
          return "stopped" as const;
        }),
    });
    const db = database(filename);
    const saved = yield* withGoals(
      db,
      service,
      Effect.gen(function* () {
        const goals = yield* WorkbenchGoals;
        const workflows = yield* Workflows.Workflows;
        const { taskId } = yield* goals.submit("project-1", "admin", {
          requestId: "cancel-followup-goal",
          goal: "Write a report",
        });
        yield* goals.awaitIdle(taskId);
        const completed = yield* goals.get("project-1", taskId);
        expect(completed.status).toBe("completed");
        expect(completed.result).toMatchObject({ text: "synthesis output" });
        yield* goals.message("project-1", taskId, "admin", {
          requestId: "cancelled-followup",
          text: "Explain the conclusion",
        });
        const runId = yield* Deferred.await(ready);
        expect(runId).not.toBe(completed.execution?.runId);
        yield* goals.message("project-1", taskId, "admin", {
          requestId: "queued-followup",
          text: "Summarize the report",
        });
        yield* workflows.cancel(runId);
        yield* goals.awaitIdle(taskId);
        expect(interrupted).toHaveLength(1);
        expect(yield* workflows.get(runId)).toMatchObject({ run: { status: "cancelled" } });
        expect(yield* goals.get("project-1", taskId)).toMatchObject({
          status: "completed",
          result: completed.result,
          steps: completed.steps,
          replyPending: true,
        });
        expect(openGoalStore(db).get(taskId).messages).toMatchObject([
          { requestId: "cancelled-followup", handled: true },
          { requestId: "queued-followup", handled: false },
        ]);
        return { taskId, completed, runId };
      }).pipe(Effect.ensuring(Deferred.succeed(stopped, undefined))),
      directory,
    ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
    blockFollowup = false;
    const reopened = new NodeSqlite.DatabaseSync(filename);
    yield* withGoals(
      reopened,
      service,
      Effect.gen(function* () {
        const goals = yield* WorkbenchGoals;
        const workflows = yield* Workflows.Workflows;
        yield* goals.awaitIdle(saved.taskId);
        expect(yield* goals.get("project-1", saved.taskId)).toMatchObject({
          status: "completed",
          result: saved.completed.result,
          steps: saved.completed.steps,
        });
        yield* goals.message("project-1", saved.taskId, "admin", {
          requestId: "later-followup",
          text: "Explain the next steps",
        });
        yield* goals.awaitIdle(saved.taskId);
        const recovered = yield* goals.get("project-1", saved.taskId);
        expect(recovered.status).toBe("completed");
        expect(recovered.result).toEqual(saved.completed.result);
        expect(recovered.replyPending).toBeUndefined();
        expect(recovered.conversation?.filter((entry) => entry.id.startsWith("reply/"))).toEqual([
          expect.objectContaining({ id: "reply/queued-followup", text: "message output" }),
          expect.objectContaining({ id: "reply/later-followup", text: "message output" }),
        ]);
        expect(agents.calls.map((input) => input.origin.step)).toEqual([
          "plan",
          "draft",
          "synthesis",
          "message",
          "message",
          "message",
        ]);
        expect(yield* workflows.get(saved.runId)).toMatchObject({ run: { status: "cancelled" } });
      }),
      directory,
    ).pipe(Effect.ensuring(Effect.sync(() => reopened.close())));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("reuses the saved follow-up output when committing the reply fails", () =>
  Effect.gen(function* () {
    const db = yield* Effect.acquireRelease(
      Effect.sync(() => database()),
      (connection) => Effect.sync(() => connection.close()),
    );
    const agents = scriptedAgents((request) =>
      Effect.succeed(
        request.origin.step === "plan"
          ? { message: "Draft", needsInput: false, steps: [plannedStep("draft")] }
          : `${request.origin.step} output`,
      ),
    );
    yield* withGoals(
      db,
      agents.service,
      Effect.gen(function* () {
        const goals = yield* WorkbenchGoals;
        const { taskId } = yield* goals.submit("project-1", "admin", {
          requestId: "reply-save-goal",
          goal: "Write a report",
        });
        yield* goals.awaitIdle(taskId);
        const formal = (yield* goals.get("project-1", taskId)).result;
        db.exec(`CREATE TEMP TRIGGER refuse_reply BEFORE UPDATE ON workbench_goals
        WHEN instr(NEW.snapshot, 'reply/followup') > 0
        BEGIN SELECT RAISE(ABORT, 'fixture reply write failure'); END`);
        const followup = { requestId: "followup", text: "Explain the conclusion" };
        yield* goals.message("project-1", taskId, "admin", followup);
        yield* goals.awaitIdle(taskId);
        expect(yield* goals.get("project-1", taskId)).toMatchObject({
          result: formal,
          replyPending: true,
        });
        db.exec("DROP TRIGGER refuse_reply");
        const oldKey = followupKey(taskId, followup.requestId);
        const store = openGoalStore(db);
        const oldRunId = store.get(taskId).runIds?.[oldKey];
        expect(oldRunId).toBeDefined();
        yield* goals.message("project-1", taskId, "admin", followup);
        yield* goals.awaitIdle(taskId);
        const recovered = yield* goals.get("project-1", taskId);
        expect(recovered.execution?.runId).not.toBe(oldRunId);
        expect(recovered.result).toEqual(formal);
        expect(recovered.replyPending).toBeUndefined();
        expect(recovered.conversation?.filter((entry) => entry.id === "reply/followup")).toEqual([
          expect.objectContaining({ text: "message output" }),
        ]);
        expect(agents.calls.filter((request) => request.origin.step === "message")).toHaveLength(1);
        const activity = db
          .prepare(
            "SELECT activity_key AS key FROM workbench_goal_activities WHERE task_id = ? AND activity_key LIKE 'message/%'",
          )
          .get(taskId) as { key: string };
        const cached = store.activity(taskId, activity.key);
        expect(
          store.persistActivity(
            taskId,
            activity.key,
            { ...cached, output: "Outdated" },
            undefined,
            oldKey,
          ),
        ).toBe(false);
        expect(store.activity(taskId, activity.key)).toEqual(cached);
      }),
    );
  }).pipe(Effect.scoped),
);

it.effect(
  "asks for missing input in the root thread and idempotently delivers the user's answer there",
  () =>
    Effect.gen(function* () {
      const db = database();
      let planning = 0;
      const agents = scriptedAgents((input) =>
        Effect.sync(() => {
          if (input.origin.step === "plan") {
            planning++;
            if (planning === 1)
              return { message: "Which location are we hiring for?", needsInput: true, steps: [] };
            if (planning === 2)
              return { message: "Which period applies?", needsInput: true, steps: [] };
            return {
              message: "I will research Shanghai",
              needsInput: false,
              steps: [plannedStep("research")],
            };
          }
          return `${input.origin.step} result`;
        }),
      );
      yield* withGoals(
        db,
        agents.service,
        Effect.gen(function* () {
          const goals = yield* WorkbenchGoals;
          const { taskId } = yield* goals.submit("project-1", "admin", {
            goal: "Hiring report",
            requestId: "question",
          });
          yield* goals.awaitIdle(taskId);
          expect(yield* goals.get("project-1", taskId)).toMatchObject({
            status: "waiting_input",
            message: "Which location are we hiring for?",
            result: null,
          });
          yield* goals.message("project-1", taskId, "admin", {
            text: "Shanghai",
            requestId: "answer",
          });
          yield* goals.awaitIdle(taskId);
          expect(yield* goals.get("project-1", taskId)).toMatchObject({
            status: "waiting_input",
            message: "Which period applies?",
          });
          yield* goals.message("project-1", taskId, "admin", {
            text: "Q4 2025",
            requestId: "time-period",
          });
          yield* goals.awaitIdle(taskId);
          expect(yield* goals.get("project-1", taskId)).toMatchObject({ status: "completed" });
          yield* goals.message("project-1", taskId, "admin", {
            text: "Shanghai",
            requestId: "answer",
          });
          yield* goals.awaitIdle(taskId);
          const planningCalls = agents.calls.filter((item) => item.origin.step === "plan");
          expect(planningCalls).toHaveLength(3);
          expect(planningCalls[1]?.thread).toBe("thread-plan");
          expect(planningCalls[1]?.prompt).toContain("Shanghai");
          expect(planningCalls[2]?.prompt).toContain("Shanghai");
          expect(planningCalls[2]?.prompt).toContain("Q4 2025");
          const synthesis = agents.calls.find((item) => item.origin.step === "synthesis");
          expect(synthesis?.prompt).toContain("Shanghai");
          expect(synthesis?.prompt).toContain("Q4 2025");
          expect(
            yield* goals
              .message("project-1", taskId, "admin", { text: "Beijing", requestId: "answer" })
              .pipe(Effect.flip),
          ).toMatchObject({ status: 409 });
        }),
      ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
    }),
);

it.effect.each([false, true])(
  "does not execute downstream or synthesize until human reviews approve the current attempt (retry failed rework=%s)",
  (failRework) =>
    Effect.gen(function* () {
      const db = database();
      const reviewer = {
        ...node("reviewer", ["root"]),
        assignee: { kind: "person", personId: "review-owner" },
      };
      db.prepare("UPDATE workbench_organization_revisions SET snapshot = ?").run(
        JSON.stringify({
          organization: {
            rootNodeId: "root",
            nodes: [
              node("root", []),
              {
                ...node("research", ["root"]),
                reviewRules: [
                  {
                    id: "quality",
                    taskType: "Research acceptance",
                    reviewerNodeId: "reviewer",
                    required: true,
                  },
                ],
              },
              node("draft", ["root"]),
              node("independent", ["root"]),
              node("unblocked", ["root"]),
              reviewer,
            ],
          },
        }),
      );
      let researchAttempts = 0;
      const agents = scriptedAgents((input) =>
        Effect.sync(() => {
          if (input.origin.step === "adjustment")
            return { decision: "confirm", message: "Retry the correction" };
          if (input.origin.step === "research") {
            if (++researchAttempts === 2 && failRework) return null;
            return {
              needsInput: false,
              text: "research reviewed output",
              handoff: {
                conclusions: ["Review the research"],
                measurements: [],
                unresolved: [],
                evidence: [
                  { kind: "own-output", stance: "supports", quote: "research reviewed output" },
                ],
              },
            };
          }
          return input.origin.step === "plan"
            ? {
                message: "Research then draft",
                needsInput: false,
                steps: [
                  { ...plannedStep("research"), reviewRuleIds: ["quality"] },
                  plannedStep("draft", ["research"]),
                  plannedStep("independent"),
                  plannedStep("unblocked", ["independent"]),
                ],
              }
            : `${input.origin.step} reviewed output`;
        }),
      );
      yield* withGoals(
        db,
        agents.service,
        Effect.gen(function* () {
          const goals = yield* WorkbenchGoals;
          const { taskId } = yield* goals.submit("project-1", "admin", {
            goal: "Reviewed report",
            requestId: "review",
          });
          yield* goals.awaitIdle(taskId);
          expect(yield* goals.get("project-1", taskId)).toMatchObject({
            status: "waiting_review",
            result: null,
            detail: {
              graph: {
                steps: expect.arrayContaining([
                  expect.objectContaining({
                    id: "review/research/research/quality",
                    kind: "humanReview",
                    status: "waiting-review",
                  }),
                ]),
                edges: expect.arrayContaining([
                  { from: "review/research/research/quality", to: "draft" },
                ]),
              },
            },
          });
          expect(agents.calls.map((item) => item.origin.step)).toEqual([
            "plan",
            "research",
            "independent",
            "unblocked",
            "proactive",
          ]);
          const previousReference = (yield* goals.get("project-1", taskId)).steps[0]!.handoff!
            .evidence[0]!.reference;
          expect(
            yield* goals.readEvidence("project-1", taskId, "admin", {
              reference: previousReference,
            }),
          ).toMatchObject({ text: "research reviewed output" });
          const reviews = createWorkbenchReviewService({
            store: createWorkbenchReviewSqliteStore(db),
          });
          const entry = reviews.listOpenReviews({ reviewerId: "review-owner" })[0]!;
          const reviewOperations = makeReviewOperations(reviews);
          expect(
            yield* reviewOperations
              .decideReview({ ...entry, decision: "approve" }, { actorId: "deputy" })
              .pipe(Effect.flip),
          ).toMatchObject({ code: "wrong_reviewer" });
          const workflows = yield* Workflows.Workflows;
          const control = (yield* workflows.questions).find((question) =>
            question.name.startsWith("goal-control/"),
          )!;
          yield* workflows.answer(control.runId, control.name, { choice: "continue" });
          const held = yield* workflows.waitFor(
            control.runId,
            (run) =>
              (run.status === "waiting" && run.detail !== control.name) || run.endedAt !== null,
          );
          expect(held.status).toBe("waiting");
          expect(yield* goals.get("project-1", taskId)).toMatchObject({
            status: "waiting_review",
            result: null,
          });
          expect(agents.calls.some((call) => call.origin.step === "synthesis")).toBe(false);
          reviews.decideReview(
            {
              ...entry,
              decision: "return",
              reason: "replace the outdated figures",
              returnToStepId: "research",
              requestId: "return-1",
            },
            { actorId: "review-owner" },
          );
          expect((yield* goals.get("project-1", taskId)).detail?.graph.steps).toEqual(
            expect.arrayContaining([
              expect.objectContaining({ id: "research", attempt: 2, status: "pending" }),
              expect.objectContaining({ id: entry.stepId, attempt: 2, status: "pending" }),
              expect.objectContaining({ id: "independent", attempt: 1, status: "done" }),
            ]),
          );
          yield* goals.wakePending;
          yield* goals.awaitIdle(taskId);
          if (failRework) {
            expect(yield* goals.get("project-1", taskId)).toMatchObject({ status: "failed" });
            const failed = yield* goals.get("project-1", taskId);
            yield* goals.adjust(
              "project-1",
              taskId,
              "admin",
              {
                requestId: "retry-rework",
                action: "redo",
                stepId: "research",
                attempt: 2,
                nodeId: "research",
                planVersionId: failed.execution!.workflowVersionId!,
                text: "Retry the correction",
              },
              { allowMaterials: false },
            );
            yield* goals.awaitIdle(taskId);
          }
          expect(yield* goals.get("project-1", taskId)).toMatchObject({
            status: "waiting_review",
            steps: [
              { id: "research", attempt: failRework ? 3 : 2 },
              { id: "draft" },
              { id: "independent" },
              { id: "unblocked", attempt: 1, status: "succeeded" },
            ],
          });
          const rework = agents.calls.filter((item) => item.origin.step === "research");
          expect(
            (yield* Effect.result(
              goals.readEvidence("project-1", taskId, "admin", { reference: previousReference }),
            ))._tag,
          ).toBe("Failure");
          expect(openGoalStore(db).contextReceipts(taskId)).toContainEqual(
            expect.objectContaining({
              stage: "rework",
              step: { id: "research", attempt: 2 },
            }),
          );
          expect(rework).toHaveLength(failRework ? 3 : 2);
          for (const replacement of rework.slice(1)) {
            const redo = failRework && replacement === rework.at(-1);
            expect(replacement.prompt).toContain(
              redo ? "Retry the correction" : "replace the outdated figures",
            );
            if (!redo) expect(replacement.prompt).toContain("research reviewed output");
            expect(replacement.thread).toBeUndefined();
          }
          expect(agents.calls.filter((item) => item.origin.step === "independent")).toHaveLength(1);
          const next = reviews.listOpenReviews()[0]!;
          reviews.decideReview(
            { ...next, decision: "approve", requestId: "approve-2" },
            { actorId: "review-owner" },
          );
          yield* goals.wakePending;
          yield* goals.awaitIdle(taskId);
          expect(yield* goals.get("project-1", taskId)).toMatchObject({ status: "completed" });
          expect(agents.calls.filter((item) => item.origin.step === "draft")).toHaveLength(1);
          expect(reviews.getReviewHistory({ taskId, stepId: next.stepId })).toMatchObject([
            {
              status: "returned",
              reason: "replace the outdated figures",
              decidedByActorId: "review-owner",
              assignedReviewerId: "review-owner",
            },
            {
              status: "approved",
              decidedByActorId: "review-owner",
              assignedReviewerId: "review-owner",
            },
          ]);
        }),
      ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
    }),
);

it.effect("runs newly approved work after a concurrent sibling finishes", () =>
  Effect.gen(function* () {
    const db = database();
    db.prepare("UPDATE workbench_organization_revisions SET snapshot = ?").run(
      JSON.stringify({
        organization: {
          rootNodeId: "root",
          nodes: [
            node("root", []),
            {
              ...node("research", ["root"]),
              reviewRules: [
                { id: "quality", taskType: "research", reviewerNodeId: "reviewer", required: true },
              ],
            },
            node("draft", ["root"]),
            node("independent", ["root"]),
            node("unblocked", ["root"]),
            {
              ...node("reviewer", ["root"]),
              assignee: { kind: "person", personId: "review-owner" },
            },
          ],
        },
      }),
    );
    const siblingStarted = yield* Deferred.make<void>();
    const releaseSibling = yield* Deferred.make<void>();
    const agents = scriptedAgents((input) =>
      Effect.gen(function* () {
        if (input.origin.step === "plan")
          return {
            message: "Review the evidence before drafting",
            needsInput: false,
            steps: [
              plannedStep("research"),
              plannedStep("draft", ["research"]),
              plannedStep("independent"),
              plannedStep("unblocked", ["independent"]),
            ],
          };
        if (input.origin.step === "unblocked") {
          yield* Deferred.succeed(siblingStarted, undefined);
          yield* Deferred.await(releaseSibling);
        }
        return `${input.origin.step} output`;
      }),
    );
    yield* withGoals(
      db,
      agents.service,
      Effect.gen(function* () {
        const goals = yield* WorkbenchGoals;
        const { taskId } = yield* goals.submit("project-1", "admin", {
          goal: "Reviewed report",
          requestId: "approval-during-sibling",
        });
        yield* Deferred.await(siblingStarted);
        expect(agents.calls.some((input) => input.origin.step === "draft")).toBe(false);
        const reviews = createWorkbenchReviewService({
          store: createWorkbenchReviewSqliteStore(db),
        });
        const entry = reviews.listOpenReviews({ reviewerId: "review-owner" })[0]!;
        reviews.decideReview(
          { ...entry, decision: "approve", requestId: "approve-during-sibling" },
          { actorId: "review-owner" },
        );
        yield* goals.wakePending;
        yield* Deferred.succeed(releaseSibling, undefined);
        yield* goals.awaitIdle(taskId);
        expect(yield* goals.get("project-1", taskId)).toMatchObject({ status: "completed" });
        expect(agents.calls.filter((input) => input.origin.step === "draft")).toHaveLength(1);
      }).pipe(Effect.ensuring(Deferred.succeed(releaseSibling, undefined))),
    ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
  }),
);

it.effect("rewakes a goal when a return supersedes a downstream clarification", () =>
  Effect.gen(function* () {
    const db = database();
    db.prepare("UPDATE workbench_organization_revisions SET snapshot = ?").run(
      JSON.stringify({
        organization: {
          rootNodeId: "root",
          nodes: [
            node("root", []),
            node("research", ["root"]),
            node("draft", ["root"]),
            node("independent", ["root"]),
            {
              ...node("audit", ["root"]),
              reviewRules: [
                { id: "quality", taskType: "*", reviewerNodeId: "reviewer", required: true },
              ],
            },
            { ...node("reviewer", ["root"]), assignee: { kind: "person", personId: "owner" } },
          ],
        },
      }),
    );
    let researchAttempts = 0;
    const agents = scriptedAgents((input) =>
      Effect.sync(() => {
        switch (input.origin.step) {
          case "plan":
            return {
              message: "Research, draft and audit",
              needsInput: false,
              steps: [
                plannedStep("research"),
                plannedStep("draft", ["research"]),
                plannedStep("audit", ["research"]),
                plannedStep("independent"),
              ],
            };
          case "research":
            return `Evidence version ${++researchAttempts}`;
          case "draft":
            return input.prompt.includes("Evidence version 2")
              ? "Draft with corrected evidence"
              : { needsInput: true, text: "Where is the missing evidence?" };
          default:
            return `${input.origin.step} output`;
        }
      }),
    );
    yield* withGoals(
      db,
      agents.service,
      Effect.gen(function* () {
        const goals = yield* WorkbenchGoals;
        const reviews = createWorkbenchReviewService({
          store: createWorkbenchReviewSqliteStore(db),
        });
        const { taskId } = yield* goals.submit("project-1", "admin", {
          goal: "Deliver audited evidence",
          requestId: "return-during-clarification",
        });
        yield* goals.awaitIdle(taskId);
        expect(yield* goals.get("project-1", taskId)).toMatchObject({ status: "waiting_input" });
        const [first] = reviews.listOpenReviews();
        reviews.decideReview(
          {
            ...first!,
            decision: "return",
            reason: "Correct the evidence",
            returnToStepId: "research",
          },
          { actorId: "owner" },
        );
        yield* goals.wakePending;
        yield* goals.awaitIdle(taskId);
        expect(yield* goals.get("project-1", taskId)).toMatchObject({
          status: "waiting_review",
          result: null,
          steps: [
            { id: "research", attempt: 2, output: "Evidence version 2" },
            { id: "draft", attempt: 2, output: "Draft with corrected evidence" },
            { id: "audit", attempt: 2, status: "succeeded" },
            { id: "independent", attempt: 1, status: "succeeded" },
          ],
        });
        const [replacement] = reviews.listOpenReviews();
        expect(replacement).toMatchObject({ attempt: 2 });
        reviews.decideReview({ ...replacement!, decision: "approve" }, { actorId: "owner" });
        yield* goals.wakePending;
        yield* goals.awaitIdle(taskId);
        expect(yield* goals.get("project-1", taskId)).toMatchObject({ status: "completed" });
      }),
    ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
  }),
);

it.live.each(["success", "missing", "resume", "interrupted"] as const)(
  "handles the 124,693-character legacy synthesis shape (%s)",
  (mode) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const folder = yield* fs.makeTempDirectoryScoped();
        const filename = path.join(folder, "state.sqlite");
        const db = database(filename);
        const ids = ["research", "measure", "audit", "checks", "limits", "risks", "draft"];
        db.prepare("UPDATE workbench_organization_revisions SET snapshot = ?").run(
          JSON.stringify({
            organization: {
              rootNodeId: "root",
              nodes: [node("root", []), ...ids.map((id) => node(id, ["root"]))],
            },
          }),
        );
        const goal = "Deliver the measured findings and exceptions";
        const steps = ids.map((id) => plannedStep(id));
        const facts = [
          "Output was 42 kWh.",
          "The instrument read 16 A.",
          "Counterevidence: calibration was overdue.",
          "One sample was independently confirmed.",
          "Scope is Site A only.",
          "Open: check Site B.",
          "The reporting period ended in March.",
        ];
        const outputs = facts.map((fact) => `${fact}\n${"x".repeat(16_000)}`);
        const legacyPrompt = () =>
          `Write the team's formal conclusion addressing the original goal. Synthesize the verified subtask outputs, do not merely concatenate them.\nRoot instructions: \nOriginal goal: ${goal}\nOutputs with subtask and attempt identifiers: ${JSON.stringify(steps.map((step, index) => ({ ...step, status: "succeeded", attempt: 1, output: outputs[index] })))}\nReviews: []`;
        outputs[0] += "x".repeat(124_693 - legacyPrompt().length);
        expect(legacyPrompt()).toHaveLength(124_693);
        const report = facts.join("\n");
        let interrupt = mode === "resume" || mode === "interrupted";
        const inFlight = yield* Deferred.make<void>();
        const agents = scriptedAgents((input) => {
          const stage = input.origin.step;
          if (stage === "plan")
            return Effect.succeed({ message: "Plan", needsInput: false, steps });
          if (inputIsLeaf(input)) return Effect.succeed(outputs[ids.indexOf(stage)]);
          if (stage === "message") return Effect.succeed("Continuing formal delivery");
          if (input.prompt.length > 120_000) return Effect.succeed(null);
          if (stage === "synthesis-extract") {
            if (interrupt && input.prompt.includes(facts[2]!)) {
              return mode === "interrupted"
                ? Deferred.succeed(inFlight, undefined).pipe(Effect.andThen(Effect.never))
                : Effect.succeed(null);
            }
            return Effect.succeed({
              conclusions: [4, 6]
                .map((index) => facts[index]!)
                .filter((fact) => input.prompt.includes(fact)),
              measurements: facts.slice(0, 2).filter((fact) => input.prompt.includes(fact)),
              counterevidence:
                mode === "missing" ? [] : [facts[2]!].filter((fact) => input.prompt.includes(fact)),
              support: [facts[3]!].filter((fact) => input.prompt.includes(fact)),
              unresolved: [facts[5]!].filter((fact) => input.prompt.includes(fact)),
              ...(facts.every((fact) => !input.prompt.includes(fact)) ||
              (mode === "missing" && input.prompt.includes(facts[2]!))
                ? { noRelevantEvidence: true }
                : {}),
            });
          }
          return Effect.succeed(facts.every((fact) => input.prompt.includes(fact)) ? report : null);
        });
        const taskId = yield* withGoals(
          db,
          agents.service,
          Effect.gen(function* () {
            const goals = yield* WorkbenchGoals;
            const { taskId } = yield* goals.submit("project-1", "admin", {
              goal,
              requestId: "large-delivery",
            });
            if (mode === "interrupted") yield* Deferred.await(inFlight);
            else yield* goals.awaitIdle(taskId);
            return taskId;
          }),
          folder,
        ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
        if (mode === "interrupted") interrupt = false;
        const reopened = new NodeSqlite.DatabaseSync(filename);
        yield* withGoals(
          reopened,
          agents.service,
          Effect.gen(function* () {
            const goals = yield* WorkbenchGoals;
            if (mode === "resume") {
              expect(yield* goals.get("project-1", taskId)).toMatchObject({
                status: "failed",
                result: null,
              });
              const successfulBatches = agents.calls.filter(
                (input) =>
                  input.origin.step === "synthesis-extract" && !input.prompt.includes(facts[2]!),
              );
              expect(successfulBatches.length).toBeGreaterThan(0);
              const beforeRetry = agents.calls.length;
              interrupt = false;
              yield* goals.message("project-1", taskId, "admin", {
                text: "Continue delivery",
                requestId: "extract-retry",
              });
              yield* goals.awaitIdle(taskId);
              const retried = agents.calls.slice(beforeRetry);
              for (const batch of successfulBatches)
                expect(retried.every((input) => input.prompt !== batch.prompt)).toBe(true);
              expect(
                retried.some(
                  (input) =>
                    input.origin.step === "synthesis-extract" && input.prompt.includes(facts[2]!),
                ),
              ).toBe(true);
            }
            if (mode === "interrupted") {
              yield* goals.awaitIdle(taskId);
              expect(
                agents.calls.filter(
                  (input) =>
                    input.origin.step === "synthesis-extract" && input.prompt.includes(facts[2]!),
                ),
              ).toHaveLength(1);
            }
            const task = yield* goals.get("project-1", taskId);
            if (mode === "missing") {
              expect(task).toMatchObject({
                status: "failed",
                result: null,
                message: expect.stringContaining("Required evidence is missing for audit"),
              });
              expect(agents.calls.some((input) => input.origin.step === "synthesis")).toBe(false);
              return;
            }
            expect(task).toMatchObject({
              status: "completed",
              result: { text: report },
              steps: outputs.map((output) => ({ attempt: 1, output })),
            });
            const receipts = openGoalStore(reopened).contextReceipts(taskId);
            const batches = receipts.flatMap((receipt) =>
              receipt.stage === "synthesis-extract" && !receipt.failure ? receipt.coverage : [],
            );
            for (const [index, stepId] of ids.entries()) {
              const covered = batches.filter((batch) => batch.stepId === stepId);
              let offset = 0;
              for (const batch of covered) {
                expect(batch).toMatchObject({ attempt: 1, start: offset });
                offset = batch.end;
              }
              expect(offset).toBe(outputs[index]!.length);
            }
            expect(
              receipts.some((receipt) => receipt.stage === "synthesis" && receipt.version === 1),
            ).toBe(true);
            expect(JSON.stringify(receipts)).not.toContain(facts[2]);
            expect(agents.calls.filter(inputIsLeaf)).toHaveLength(7);
            expect(
              agents.calls.filter((input) => input.origin.step === "synthesis-extract").length,
            ).toBeGreaterThan(1);
            expect(agents.calls.every((input) => input.prompt.length <= 120_000)).toBe(true);
          }),
          folder,
        ).pipe(Effect.ensuring(Effect.sync(() => reopened.close())));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each(["legacy", "codex", "pi", "claudeAgent"] as const)(
  "preserves structured handoffs and bounds reads to the authorized attempt (%s)",
  (driver) =>
    Effect.gen(function* () {
      const db = database();
      const blocks = [
        { id: "intro", markdown: "Private fixture prefix 🧪" },
        { id: "reading", markdown: "42 kWh at Site A" },
        { id: "calibration", markdown: "Calibration was overdue" },
        { id: "notes", markdown: "Private fixture suffix" },
      ];
      const report = blocks
        .map(({ markdown }) => markdown)
        .join(driver === "legacy" ? "\n" : "\n\n");
      const agents = scriptedAgents((input) => {
        const submit = (output: object) =>
          driver === "legacy"
            ? Effect.succeed(output)
            : checkOutput(input.outputSchema!, JSON.stringify(output)).pipe(
                Effect.map((checked) => {
                  expect(checked._tag).toBe("Success");
                  return output;
                }),
              );
        if (input.origin.step === "draft") {
          const upstream = JSON.parse(input.prompt.split("Upstream outputs: ")[1]!.split("\n")[0]!);
          const reference = upstream[0].handoff.evidence[0].reference;
          if (input.prompt.includes("Authorized excerpts:")) {
            return driver === "legacy"
              ? Effect.succeed("Draft output")
              : submit({
                  action: "submit_delivery",
                  version: 2,
                  needsInput: false,
                  blocks: [{ id: "summary", markdown: "The conclusion is limited to Site A." }],
                  handoff: {
                    conclusions: ["Site A only"],
                    measurements: [],
                    unresolved: [],
                    evidence: [
                      {
                        kind: "dependency",
                        stance: "supports",
                        reference: driver === "pi" ? { ...reference, materialId: null } : reference,
                      },
                    ],
                  },
                });
          }
          return submit({
            ...(driver === "pi"
              ? { version: 2 }
              : driver === "legacy"
                ? {}
                : { action: "read_evidence" }),
            needsInput: false,
            text: "Read the preceding paragraph",
            evidenceRequests: [{ reference, range: { start: 0, end: 22 } }],
          });
        }
        if (input.origin.step === "plan") {
          return Effect.succeed({
            message: "Plan",
            needsInput: false,
            steps: [plannedStep("research"), plannedStep("draft", ["research"])],
          });
        }
        if (input.origin.step === "research") {
          return submit({
            needsInput: false,
            ...(driver === "legacy" ? { text: report } : { version: 2, blocks }),
            handoff: {
              conclusions: ["Site A only"],
              measurements: ["42 kWh"],
              unresolved: ["Check Site B"],
              evidence:
                driver === "legacy"
                  ? [
                      { kind: "own-output", stance: "supports", quote: "42 kWh at Site A" },
                      { kind: "own-output", stance: "opposes", quote: "Calibration was overdue" },
                    ]
                  : [
                      { kind: "paragraph", stance: "supports", blockId: "reading" },
                      { kind: "paragraph", stance: "opposes", blockId: "calibration" },
                    ],
            },
          });
        }
        return Effect.succeed("Formal output");
      });
      yield* withGoals(
        db,
        agents.service,
        Effect.gen(function* () {
          const goals = yield* WorkbenchGoals;
          const { taskId } = yield* goals.submit("project-1", "admin", {
            goal: "Assess the site",
            requestId: "evidence-handoff",
          });
          yield* goals.awaitIdle(taskId);
          const task = yield* goals.get("project-1", taskId);
          expect(task.status).toBe("completed");
          expect(task.steps[0]?.output).toBe(report);
          const handoff = task.steps[0]?.handoff;
          expect(handoff).toMatchObject({
            question: "research output",
            conclusions: ["Site A only"],
            measurements: ["42 kWh"],
            unresolved: ["Check Site B"],
            evidence: [{ stance: "supports" }, { stance: "opposes" }],
          });
          const downstream = agents.calls.find((input) => input.origin.step === "draft")!.prompt;
          expect(downstream).toContain("Calibration was overdue");
          expect(downstream).not.toContain("Private fixture suffix");
          const draftTurns = agents.calls.filter((input) => input.origin.step === "draft");
          expect(draftTurns).toHaveLength(2);
          expect(draftTurns[1]?.prompt).toContain("Private fixture prefix");
          expect(draftTurns[1]?.prompt).not.toContain("Private fixture suffix");
          const reference = handoff!.evidence[0]!.reference;
          if (driver !== "legacy") {
            expect(task.steps[1]?.handoff?.evidence[0]).toMatchObject({
              reference,
              quote: "42 kWh at Site A",
              stance: "supports",
            });
            if (driver === "pi") {
              expect(task.steps[1]?.handoff?.evidence[0]?.reference).not.toHaveProperty(
                "materialId",
              );
              const saved = openGoalStore(db).leafActivity(taskId, "draft", 1)?.activity.output;
              expect(saved).toHaveProperty("handoff.evidence.0.reference.materialId", null);
            }
            expect(handoff).toMatchObject({
              version: 2,
              evidence: [
                { reference: { blockId: "reading", attempt: 1, start: 27, end: 43 } },
                { reference: { blockId: "calibration", attempt: 1, start: 45, end: 68 } },
              ],
            });
            expect(
              yield* goals.readEvidence("project-1", taskId, "admin", {
                reference: handoff!.evidence[1]!.reference,
              }),
            ).toMatchObject({ text: "Calibration was overdue" });
          }
          const read = (value = reference, actor = "admin") =>
            goals.readEvidence("project-1", taskId, actor, { reference: value });
          expect(yield* read()).toMatchObject({
            text: "42 kWh at Site A",
            omittedBefore: true,
            omittedAfter: true,
          });
          for (const forged of [
            { ...reference, taskId: "other-task" },
            { ...reference, projectId: "other-project" },
            { ...reference, attempt: 2 },
            { ...reference, digest: "0".repeat(64) },
            { ...reference, end: reference.end + 1 },
          ]) {
            expect((yield* Effect.result(read(forged)))._tag).toBe("Failure");
          }
          expect((yield* Effect.result(read(reference, "different-owner")))._tag).toBe("Failure");
        }),
        undefined,
        Layer.mock(ProviderRegistry)({
          getProviders: Effect.succeed([
            Object.assign({}, providerSnapshots[0], {
              driver: driver === "legacy" ? "codex" : driver,
            }) as never,
          ]),
        }),
      ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
    }),
);

it.effect.each(["recoverable", "missing source", "v2 retry", "failed rebinding"] as const)(
  "resumes an H3-shaped incident from an isolated SQLite copy (%s)",
  (mode) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const folder = yield* fs.makeTempDirectoryScoped();
        const original = `${folder}/original.sqlite`;
        const copy = `${folder}/copy.sqlite`;
        const siblingIds = ["H1", "H2", "H4"];
        const downstreamIds = ["D1", "D2", "D3", "D4", "D5"];
        const steps = [
          plannedStep("startup"),
          ...[...siblingIds, "H3"].map((id) => plannedStep(id, ["startup"])),
          ...downstreamIds.map((id) => plannedStep(id, ["H3", ...siblingIds])),
        ];
        const paragraphId = (number: number) =>
          mode === "v2 retry" ? `saved-${number}` : `p${number}`;
        const longParagraph = `The meter calibration was overdue. ${"Calibration log recorded. ".repeat(85).trim()} End of log.`;
        const originalBlocks = [
          { id: paragraphId(1), markdown: "The source reports 42 kWh at Site A." },
          { id: paragraphId(2), markdown: longParagraph },
          ...Array.from({ length: 9 }, (_, index) => ({
            id: paragraphId(index + 3),
            markdown: `Independent cross-check ${index + 1}.`,
          })),
        ];
        const report = originalBlocks.map(({ markdown }) => markdown).join("\n\n");
        const db = database(original);
        db.prepare("UPDATE workbench_organization_revisions SET snapshot = ?").run(
          JSON.stringify({
            organization: {
              rootNodeId: "root",
              nodes: [
                node("root", []),
                ...steps.map(({ id }) =>
                  id === "H1"
                    ? {
                        ...node(id, ["root"]),
                        reviewRules: [
                          {
                            id: "quality",
                            taskType: "*",
                            reviewerNodeId: "reviewer",
                            required: true,
                          },
                        ],
                      }
                    : node(id, ["root"]),
                ),
                {
                  ...node("reviewer", ["root"]),
                  assignee: { kind: "person", personId: "review-owner" },
                },
              ],
            },
          }),
        );
        const originalAgents = scriptedAgents((input) =>
          Effect.succeed(
            input.origin.step === "plan"
              ? {
                  message: "Research",
                  needsInput: false,
                  steps: steps.map((step) =>
                    step.id === "H1" ? { ...step, reviewRuleIds: ["quality"] } : step,
                  ),
                }
              : input.origin.step === "H3"
                ? {
                    needsInput: false,
                    ...(mode === "v2 retry"
                      ? { version: 2, blocks: originalBlocks }
                      : { text: report }),
                    handoff: {
                      conclusions: ["Site A only"],
                      measurements: [],
                      unresolved: [],
                      evidence: Array.from({ length: 10 }, (_, index) => ({
                        stance: index === 9 ? "opposes" : "supports",
                        ...(mode === "v2 retry"
                          ? {
                              kind: "paragraph",
                              blockId: index === 0 ? "wrong-id" : paragraphId(index + 1),
                            }
                          : {
                              kind: "own-output",
                              quote:
                                index < 4
                                  ? originalBlocks[index]!.markdown.slice(0, 34)
                                  : `Paraphrased reading ${index + 1}`,
                            }),
                      })),
                    },
                  }
                : "Accepted output",
          ),
        );
        const taskId = yield* withGoals(
          db,
          originalAgents.service,
          Effect.gen(function* () {
            const goals = yield* WorkbenchGoals;
            const { taskId } = yield* goals.submit("project-1", "admin", {
              goal: "Compare the site readings and their limitations",
              requestId: "h3-incident",
            });
            yield* goals.awaitIdle(taskId);
            const reviews = createWorkbenchReviewService({
              store: createWorkbenchReviewSqliteStore(db),
            });
            const [gate] = reviews.getTask(taskId)!.reviews;
            reviews.decideReview({ ...gate!, decision: "approve" }, { actorId: "review-owner" });
            const failed = yield* goals.get("project-1", taskId);
            expect(failed).toMatchObject({ status: "failed", result: null });
            expect(failed.message).toContain(
              mode === "v2 retry" ? "missing paragraph ID" : "Evidence item 10",
            );
            expect(failed.steps.find(({ id }) => id === "H3")).toMatchObject({
              attempt: 1,
              status: "failed",
            });
            return taskId;
          }),
          folder,
        ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
        yield* fs.copyFile(original, copy);
        const answer = "The original calibration log confirms the meter calibration was overdue.";
        const retryText = "Rebind the research evidence using the authorized source paragraphs.";
        let changeDraft = mode === "failed rebinding";
        const recoveryAgents = scriptedAgents((input) => {
          if (input.origin.step === "adjustment")
            return Effect.succeed({ decision: "confirm", message: retryText });
          if (input.origin.step === "clarification-answer")
            return Effect.succeed({
              message: "Resuming H3",
              answers: [{ stepId: "H3", input: answer }],
            });
          if (input.origin.step !== "H3") return Effect.succeed("Accepted output");
          if (mode === "v2 retry") expect(input.prompt).toContain(retryText);
          expect(input.prompt).toContain(
            `"id":"${paragraphId(1)}","markdown":"The source reports 42 kWh at Site A."`,
          );
          expect(input.prompt).toContain(
            mode === "v2 retry" ? "wrong-id" : "Paraphrased reading 10",
          );
          if (mode === "missing source" && !input.prompt.includes(answer))
            return Effect.succeed({
              needsInput: true,
              text: "Evidence item 10 needs the original Site B calibration log.",
            });
          return Effect.succeed({
            version: 2,
            needsInput: false,
            blocks: changeDraft
              ? originalBlocks.map((block, index) =>
                  index === 0 ? { ...block, markdown: "An incorrect replacement draft." } : block,
                )
              : originalBlocks,
            handoff: {
              conclusions: ["Site A only"],
              measurements: ["42 kWh"],
              unresolved: [],
              evidence: [
                ...Array.from({ length: 9 }, (_, index) => ({
                  kind: "paragraph",
                  stance: "supports",
                  blockId: originalBlocks[index === 0 ? 0 : index + 1]!.id,
                })),
                { kind: "paragraph", stance: "opposes", blockId: paragraphId(2) },
              ],
            },
          });
        });
        const reopened = new NodeSqlite.DatabaseSync(copy);
        yield* withGoals(
          reopened,
          recoveryAgents.service,
          Effect.gen(function* () {
            const goals = yield* WorkbenchGoals;
            const failed = yield* goals.get("project-1", taskId);
            const retry = {
              requestId: "recover-h3",
              action: "redo" as const,
              stepId: "H3",
              attempt: 1,
              nodeId: "H3",
              planVersionId: failed.execution!.workflowVersionId!,
              text: retryText,
            };
            yield* goals.adjust("project-1", taskId, "admin", retry, { allowMaterials: false });
            yield* goals.awaitIdle(taskId);
            yield* goals.adjust("project-1", taskId, "admin", retry, { allowMaterials: false });
            yield* goals.awaitIdle(taskId);
            let task = yield* goals.get("project-1", taskId);
            expect(task.steps.filter(({ id }) => ["startup", ...siblingIds].includes(id))).toEqual(
              expect.arrayContaining(
                ["startup", ...siblingIds].map((id) =>
                  expect.objectContaining({ id, attempt: 1, status: "succeeded" }),
                ),
              ),
            );
            expect(
              task.detail?.graph.steps.find(({ id }) => id === "review/H1/H1/quality")?.status,
            ).toBe("done");
            expect(
              recoveryAgents.calls.filter(({ origin }) =>
                ["startup", ...siblingIds, "plan"].includes(origin.step),
              ),
            ).toHaveLength(0);
            expect(recoveryAgents.calls.filter(({ origin }) => origin.step === "H3")).toHaveLength(
              1,
            );
            if (mode === "missing source") {
              expect(task.result).toBeNull();
              expect(task.steps.find(({ id }) => id === "H3")).toMatchObject({
                attempt: 2,
                status: "waiting_input",
                message: "Evidence item 10 needs the original Site B calibration log.",
              });
              expect(
                recoveryAgents.calls.filter(({ origin }) => downstreamIds.includes(origin.step)),
              ).toHaveLength(0);
              yield* goals.message("project-1", taskId, "admin", {
                requestId: "supply-h3-log",
                text: answer,
              });
              yield* goals.awaitIdle(taskId);
              task = yield* goals.get("project-1", taskId);
            }
            if (mode === "failed rebinding") {
              for (const attempt of [2, 3]) {
                expect(task.result).toBeNull();
                expect(task.steps.find(({ id }) => id === "H3")).toMatchObject({
                  attempt,
                  status: "failed",
                  message: expect.stringContaining("saved paragraphs unchanged"),
                });
                changeDraft = attempt === 2;
                yield* goals.adjust(
                  "project-1",
                  taskId,
                  "admin",
                  {
                    ...retry,
                    requestId: `rebind-original-h3-after-${attempt}`,
                    attempt,
                  },
                  { allowMaterials: false },
                );
                yield* goals.awaitIdle(taskId);
                task = yield* goals.get("project-1", taskId);
              }
            }
            expect(task.status, task.message).toBe("completed");
            const recovered = task.steps.find(({ id }) => id === "H3");
            const attempt = mode === "failed rebinding" ? 4 : 2;
            expect(recovered).toMatchObject({
              attempt,
              status: "succeeded",
              output: report,
              handoff: { version: 2, recoveredFromAttempt: 1 },
            });
            expect(recovered?.handoff?.evidence).toHaveLength(10);
            const opposing = recovered!.handoff!.evidence[9]!;
            expect(opposing).toMatchObject({
              stance: "opposes",
              reference: { blockId: paragraphId(2), attempt },
            });
            const { reference } = opposing;
            expect(reference.end - reference.start).toBe(longParagraph.length);
            expect(
              yield* goals.readEvidence("project-1", taskId, "admin", { reference }),
            ).toMatchObject({
              text: longParagraph.slice(0, 2_000),
              omittedAfter: true,
            });
            expect(
              yield* goals.readEvidence("project-1", taskId, "admin", {
                reference,
                range: { start: reference.end - 11, end: reference.end },
              }),
            ).toMatchObject({ text: "End of log." });
            expect(
              recoveryAgents.calls.filter(({ origin }) => downstreamIds.includes(origin.step)),
            ).toHaveLength(5);
          }),
          folder,
        ).pipe(Effect.ensuring(Effect.sync(() => reopened.close())));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([
  "valid",
  "stale approval",
  "tampered material",
  "revoked material",
  "invented excerpt",
  "pre-provider failure",
  "workspace failure before provider",
] as const)("rechecks approvals and evidence on formal-result persistence retry (%s)", (mode) =>
  Effect.gen(function* () {
    const db = database();
    db.prepare("UPDATE workbench_organization_revisions SET snapshot = ?").run(
      JSON.stringify({
        organization: {
          rootNodeId: "root",
          nodes: [
            node("root", []),
            node("draft", ["root"]),
            {
              ...node("research", ["root"]),
              reviewRules: [
                { id: "quality", taskType: "*", reviewerNodeId: "reviewer", required: true },
              ],
            },
            {
              ...node("reviewer", ["root"]),
              assignee: { kind: "person", personId: "review-owner" },
            },
          ],
        },
      }),
    );
    const preProviderFailure = mode === "pre-provider failure";
    const workspaceFailure = mode === "workspace failure before provider";
    const retriesFailedAttempt = preProviderFailure || workspaceFailure;
    let workspaceUnavailable = false;
    const usesMaterial =
      preProviderFailure ||
      mode === "tampered material" ||
      mode === "revoked material" ||
      mode === "invented excerpt";
    const sourceText = "Private source. Measured 42 kWh, Site A only.";
    let materialId: string;
    const agents = scriptedAgents((input) => {
      if (input.origin.step === "adjustment")
        return Effect.succeed({ decision: "confirm", message: "Retry" });
      if (input.origin.step === "plan") {
        return Effect.succeed({
          message: "Research",
          needsInput: false,
          steps: [
            plannedStep("research"),
            ...(retriesFailedAttempt ? [plannedStep("draft", ["research"])] : []),
          ],
        });
      }
      if (usesMaterial && input.origin.step === "research") {
        return Effect.succeed({
          needsInput: false,
          text: "research final output",
          handoff: {
            conclusions: ["Site A measured 42 kWh"],
            measurements: ["42 kWh"],
            unresolved: [],
            evidence: [
              {
                kind: "material",
                stance: "supports",
                materialId,
                quote: mode === "invented excerpt" ? "100 kWh" : "42 kWh",
              },
            ],
          },
        });
      }
      return Effect.succeed(`${input.origin.step} final output`);
    });
    yield* withGoals(
      db,
      agents.service,
      Effect.gen(function* () {
        const goals = yield* WorkbenchGoals;
        const files = yield* Files.WorkbenchFiles;
        const fs = yield* FileSystem.FileSystem;
        const owner = { kind: "workbench-admin", userId: "admin" } as const;
        const staged = usesMaterial
          ? yield* files.stage({
              scope: { kind: "project", projectId: "project-1" },
              actor: owner,
              file: {
                name: "reading.txt",
                mimeType: "text/plain",
                bytes: new TextEncoder().encode(sourceText),
              },
            })
          : undefined;
        if (staged) materialId = staged.materialId;
        db.exec(
          "CREATE TRIGGER fail_result BEFORE INSERT ON workbench_goal_results BEGIN SELECT RAISE(FAIL, 'disk full'); END",
        );
        const { taskId } = yield* goals.submit(
          "project-1",
          "admin",
          {
            goal: "Formal report",
            requestId: "save",
            ...(staged ? { materialIds: [staged.materialId] } : {}),
          },
          { allowMaterials: usesMaterial },
        );
        yield* goals.awaitIdle(taskId);
        if (mode === "invented excerpt") {
          expect(yield* goals.get("project-1", taskId)).toMatchObject({
            status: "failed",
            result: null,
            message: expect.stringContaining("Evidence item 1 has no unique exact match"),
          });
          expect(agents.calls.some((input) => input.origin.step === "synthesis")).toBe(false);
          expect(openGoalStore(db).contextReceipts(taskId)).toContainEqual(
            expect.objectContaining({ stage: "verification", failure: "invalid_evidence" }),
          );
          return;
        }
        if (staged) {
          const claim = (yield* goals.get("project-1", taskId)).steps[0]!.handoff!.evidence[0]!;
          expect(claim.quote).toBeUndefined();
          const request = { reference: claim.reference };
          expect(
            (yield* Effect.result(goals.readEvidence("project-1", taskId, "admin", request)))._tag,
          ).toBe("Failure");
          expect(
            yield* goals.readEvidence("project-1", taskId, "admin", request, {
              allowMaterials: true,
            }),
          ).toMatchObject({ text: "42 kWh" });
        }
        const reviewStore = createWorkbenchReviewSqliteStore(db);
        const reviews = createWorkbenchReviewService({ store: reviewStore });
        const [entry] = reviews.listOpenReviews();
        const goalStore = openGoalStore(db);
        const originalHandoff = preProviderFailure
          ? goalStore.get(taskId).steps[0]!.handoff!
          : undefined;
        if (originalHandoff) {
          goalStore.mutate(taskId, (goal) => {
            goal.steps[0]!.handoff = {
              ...originalHandoff,
              evidence: originalHandoff.evidence.map((claim) => ({
                ...claim,
                quote: "Mismatched upstream quote",
              })),
            };
          });
        }
        reviews.decideReview({ ...entry!, decision: "approve" }, { actorId: "review-owner" });
        workspaceUnavailable = workspaceFailure;
        yield* goals.wakePending;
        yield* goals.awaitIdle(taskId);
        if (retriesFailedAttempt) {
          const snapshot = yield* goals.get("project-1", taskId);
          const failed = snapshot.steps.find((step) => step.id === "draft");
          expect(failed, snapshot.message).toMatchObject({
            attempt: 1,
            status: "failed",
            message: expect.stringContaining(
              workspaceFailure ? "无法打开项目工作目录" : "Required evidence",
            ),
          });
          expect(agents.calls.some((call) => call.origin.step === "draft")).toBe(false);
          workspaceUnavailable = false;
          if (originalHandoff) {
            goalStore.mutate(taskId, (goal) => {
              goal.steps[0]!.handoff = originalHandoff;
            });
          }
          yield* goals.adjust(
            "project-1",
            taskId,
            "admin",
            {
              requestId: "retry-draft",
              action: "redo",
              stepId: "draft",
              attempt: 1,
              nodeId: "draft",
              planVersionId: snapshot.execution!.workflowVersionId!,
              text: "Retry",
            },
            { allowMaterials: true },
          );
          yield* goals.awaitIdle(taskId);
          expect(agents.calls.filter((call) => call.origin.step === "draft")).toHaveLength(1);
          const earlier = yield* Effect.gen(function* () {
            const details = yield* GoalStepDetails.GoalStepDetails;
            return yield* details.activity("project-1", taskId, "draft", 2, 1);
          }).pipe(
            Effect.provide(
              GoalStepDetails.layer.pipe(
                Layer.provide(Layer.effect(GoalDatabase, makeGoalDatabase(db))),
                Layer.provide(Layer.mock(GoalProject)({})),
                Layer.provide(Layer.mock(TaskDetailThreads.TaskDetailThreads)({})),
              ),
            ),
          );
          expect(earlier).toMatchObject({
            stepId: "draft",
            attempt: 1,
            currentAction: "失败",
            activities: [{ title: failed!.message, stepId: "draft", attempt: 1 }],
          });
          return;
        }
        expect(yield* goals.get("project-1", taskId)).toMatchObject({
          status: "pending_delivery",
          result: null,
        });
        db.exec("DROP TRIGGER fail_result");
        if (mode === "stale approval") {
          reviewStore.mutateTask(taskId, (state) => {
            state.stepRuns.research!.attempt++;
            return state;
          });
        }
        if (mode === "tampered material")
          yield* fs.writeFileString(staged!.absolutePath, "Edited after synthesis");
        if (mode === "revoked material")
          yield* files.remove({ projectId: "project-1", actor: owner, materialId });
        yield* goals.retryDelivery("project-1", taskId);
        yield* goals.awaitIdle(taskId);
        expect(yield* goals.get("project-1", taskId)).toMatchObject(
          mode === "valid"
            ? { status: "completed", result: { text: "synthesis final output" } }
            : { status: "pending_delivery", result: null },
        );
        expect(agents.calls.filter((item) => item.origin.step === "synthesis")).toHaveLength(1);
        expect(agents.calls.filter((item) => item.origin.step === "research")).toHaveLength(1);
      }).pipe(Effect.provide(NodeServices.layer)),
      () =>
        workspaceUnavailable
          ? Effect.fail(
              new ProjectOperationError({
                operation: "normalize-workspace",
                cause: "Workspace missing",
              }),
            )
          : Effect.succeed(ProjectId.make("t3-project-1")),
    ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
  }),
);

it.effect.each([
  ["omitted", "omitted required review for accept on research"],
  ["wrong owner", "omitted required review for accept on research"],
  ["unassigned reviewer", "assigned human reviewer"],
  ["malformed", "did not return a valid plan"],
  ["missing output", "did not return a valid plan"],
  ["failed turn", "The plan branch failed"],
] as const)(
  "handles required-review planning when the review or result is %s",
  ([issue, feedback]) =>
    Effect.gen(function* () {
      const db = database();
      const required = { ownerNodeId: "research", ruleId: "accept" };
      const rule = {
        id: required.ruleId,
        taskType: "Accept evidence",
        reviewerNodeId: "reviewer",
        required: false,
      };
      db.prepare("UPDATE workbench_organization_revisions SET snapshot = ?").run(
        JSON.stringify({
          organization: {
            rootNodeId: "root",
            nodes: [
              { ...node("root", []), reviewRules: [{ ...rule, reviewerNodeId: "other" }] },
              {
                ...node("research", ["root"]),
                reviewRules: [rule, { ...rule, id: "unassigned", reviewerNodeId: "draft" }],
              },
              node("draft", ["root"]),
              {
                ...node("reviewer", ["root"]),
                assignee: { kind: "person", personId: "review-owner" },
              },
              { ...node("other", ["root"]), assignee: { kind: "person", personId: "other-owner" } },
            ],
          },
        }),
      );
      const correctedText = "Review the evidence produced by research";
      const agents = scriptedAgents((input) => {
        if (input.origin.step !== "plan") return Effect.succeed(`${input.origin.step} output`);
        const isCorrection = input.prompt.includes(correctedText);
        if (!isCorrection && issue === "failed turn") return Effect.succeed(null);
        if (!isCorrection && issue === "missing output") return Effect.undefined;
        const reviewRules = isCorrection
          ? [required]
          : issue === "wrong owner"
            ? [{ ...required, ownerNodeId: "root" }]
            : issue === "malformed"
              ? [{ ruleId: required.ruleId }]
              : [];
        return Effect.succeed({
          message: "Research then draft",
          needsInput: false,
          steps: [{ ...plannedStep("research"), reviewRules }, plannedStep("draft", ["research"])],
        });
      });
      yield* withGoals(
        db,
        agents.service,
        Effect.gen(function* () {
          const goals = yield* WorkbenchGoals;
          const teamId = openGoalStore(db).context("project-1").teamId;
          const corrected = { teamId, rules: [required] };
          const submit = {
            goal: "Deliver a report based on approved evidence",
            requestId: "review-coverage",
            reviewRequirements:
              issue === "unassigned reviewer"
                ? { teamId, rules: [{ ...required, ruleId: "unassigned" }] }
                : corrected,
          };
          const { taskId } = yield* goals.submit("project-1", "admin", submit);
          yield* goals.awaitIdle(taskId);
          expect(yield* goals.get("project-1", taskId)).toMatchObject({
            status: issue === "failed turn" ? "failed" : "waiting_input",
            ...(issue !== "failed turn" && { canEditReviewRequirements: true }),
            steps: [],
            message: expect.stringContaining(feedback),
            result: null,
          });
          expect(yield* goals.pinnedPlan("project-1", taskId).pipe(Effect.flip)).toMatchObject({
            status: 404,
          });
          const planningCalls = issue === "unassigned reviewer" ? [] : ["plan"];
          if (issue === "failed turn") planningCalls.push("proactive");
          expect(agents.calls.map((input) => input.origin.step)).toEqual(planningCalls);
          const receipts = openGoalStore(db).contextReceipts(taskId);
          if (issue === "unassigned reviewer") {
            expect(receipts).toHaveLength(0);
          } else {
            const failure =
              issue === "failed turn"
                ? "agent_turn_failed"
                : issue === "malformed" || issue === "missing output"
                  ? "invalid_agent_output"
                  : "plan_validation";
            expect(receipts).toMatchObject([{ stage: "plan", failure }]);
            expect(JSON.stringify(receipts)).not.toContain(feedback);
          }
          if (issue === "failed turn") return;
          const reply = {
            requestId: "correct-review",
            text: correctedText,
            ...(issue === "unassigned reviewer" && { reviewRequirements: corrected }),
          };
          expect(yield* goals.message("project-1", taskId, "admin", reply)).toEqual({ taskId });
          yield* goals.awaitIdle(taskId);
          expect(yield* goals.submit("project-1", "admin", submit)).toEqual({ taskId });
          expect(yield* goals.message("project-1", taskId, "admin", reply)).toEqual({ taskId });
          yield* goals.awaitIdle(taskId);
          expect(
            yield* goals
              .message("project-1", taskId, "admin", {
                ...reply,
                reviewRequirements: { teamId, rules: [] },
              })
              .pipe(Effect.flip),
          ).toMatchObject({ code: "idempotency_conflict" });
          expect(yield* goals.pinnedPlan("project-1", taskId)).toMatchObject({
            reviewRequirements: corrected,
          });
          expect(yield* goals.get("project-1", taskId)).toMatchObject({
            status: "waiting_review",
            result: null,
          });
          expect(agents.calls.map((input) => input.origin.step).slice(-3)).toEqual([
            "plan",
            "research",
            "proactive",
          ]);
          const replan = openGoalStore(db)
            .contextReceipts(taskId)
            .findLast((receipt) => receipt.stage === "plan");
          expect(replan).toMatchObject({
            planningRound: 1,
            requestedSession: issue === "unassigned reviewer" ? "new_thread" : "continue_thread",
          });
          expect(replan?.failure).toBeUndefined();
          const reviews = createWorkbenchReviewService({
            store: createWorkbenchReviewSqliteStore(db),
          });
          const [entry] = reviews.listOpenReviews();
          expect(reviews.listOpenReviews()).toHaveLength(1);
          expect(entry).toMatchObject({
            stepId: "review/research/research/accept",
            assignedReviewerId: "review-owner",
          });
          const { organization, revision } = openGoalStore(db).context("project-1");
          const revisedOrganization = {
            ...organization,
            nodes: organization.nodes.map((node) =>
              node.id === "reviewer"
                ? { ...node, assignee: { kind: "person", personId: "replacement-reviewer" } }
                : node,
            ),
          };
          db.prepare("INSERT INTO workbench_organization_revisions VALUES (?, ?, ?)").run(
            teamId,
            revision + 1,
            JSON.stringify({ organization: revisedOrganization }),
          );
          reviews.decideReview(
            { ...entry!, decision: "approve", requestId: "approve" },
            { actorId: "review-owner" },
          );
          yield* goals.wakePending;
          yield* goals.awaitIdle(taskId);
          expect(yield* goals.get("project-1", taskId)).toMatchObject({
            status: "completed",
            result: { text: "synthesis output" },
          });
          expect(agents.calls.map((input) => input.origin.step).slice(-4)).toEqual([
            "research",
            "proactive",
            "draft",
            "synthesis",
          ]);
        }),
      ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
    }),
);

it.effect.each([
  ["root assignment", [{ ...plannedStep("research"), nodeId: "root" }]],
  ["missing leaf", [{ ...plannedStep("research"), nodeId: "unknown" }]],
  ["dependency cycle", [plannedStep("research", ["draft"]), plannedStep("draft", ["research"])]],
  ["unknown dependency", [plannedStep("research", ["missing"])]],
  ["unknown review rule", [{ ...plannedStep("research"), reviewRuleIds: ["unknown"] }]],
  ["duplicate subtask", [plannedStep("research"), plannedStep("research")]],
] as const)("rejects a planner's %s before dispatching any leaf", ([label, steps]) =>
  Effect.gen(function* () {
    const db = database();
    const agents = scriptedAgents(() =>
      Effect.succeed({ message: "Plan", needsInput: false, steps }),
    );
    yield* withGoals(
      db,
      agents.service,
      Effect.gen(function* () {
        const goals = yield* WorkbenchGoals;
        const { taskId } = yield* goals.submit("project-1", "admin", {
          goal: "Invalid plan",
          requestId: label,
        });
        yield* goals.awaitIdle(taskId);
        expect(agents.calls[0]?.prompt).toContain(`exact Agent role IDs: ["research","draft"]`);
        expect(yield* goals.get("project-1", taskId)).toMatchObject({
          status: label === "unknown review rule" ? "waiting_input" : "failed",
          result: null,
        });
        expect(agents.calls.map((item) => item.origin.step)).toEqual(
          label === "unknown review rule" ? ["plan"] : ["plan", "proactive"],
        );
      }),
    ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
  }),
);

it.effect("pins a seven-step reviewed plan from a 277,338-character planning fixture", () =>
  Effect.gen(function* () {
    const db = database();
    const goal =
      "Deliver a report from approved evidence. Exclude estimates. Output a dated table.";
    const rootInstructions = "Preserve contradictory evidence in the report.";
    const handbook = "research-only: record conflicting measurements";
    const reviewer = {
      ...node("reviewer", ["root"]),
      assignee: { kind: "person", personId: "review-owner" },
    };
    const review = { ownerNodeId: "research", ruleId: "accept" };
    const roles = ["research", "analysis", "verify", "draft", "edit", "format", "deliver"];
    const organization = {
      rootNodeId: "root",
      nodes: [
        { ...node("root", []), prompt: rootInstructions },
        {
          ...node("research", ["root"]),
          prompt: handbook,
          reviewRules: [
            {
              id: review.ruleId,
              taskType: "Approve primary evidence",
              reviewerNodeId: reviewer.id,
              required: true,
            },
          ],
        },
        ...roles.slice(1).map((id) => node(id, ["root"])),
        reviewer,
      ],
    };
    const fullPlanningInput = () =>
      `Original goal: ${goal}\nOrganization: ${JSON.stringify(organization)}\nRequired goal reviews: ${JSON.stringify([review])}`;
    reviewer.prompt = "章".repeat(277_338 - fullPlanningInput().length);
    expect(fullPlanningInput()).toHaveLength(277_338);
    db.prepare("UPDATE workbench_organization_revisions SET snapshot = ?").run(
      JSON.stringify({ organization }),
    );
    const steps = roles.map((id, index) => ({
      ...plannedStep(id, index === 0 ? [] : [roles[index - 1]!]),
      ...(index === 0 ? { reviewRules: [review] } : {}),
    }));
    const agents = scriptedAgents((input) => {
      if (input.origin.step !== "plan") return Effect.succeed("Evidence collected");
      if (expandAssistantCitationsForProvider(input.prompt).length > 120_000)
        return Effect.succeed(null);
      return Effect.succeed({ message: "Research before drafting", needsInput: false, steps });
    });
    yield* withGoals(
      db,
      agents.service,
      Effect.gen(function* () {
        const goals = yield* WorkbenchGoals;
        const { taskId } = yield* goals.submit("project-1", "admin", {
          goal,
          requestId: "oversized-planning-fixture",
          reviewRequirements: { teamId: "team-1", rules: [review] },
        });
        yield* goals.awaitIdle(taskId);
        expect(yield* goals.pinnedPlan("project-1", taskId)).toMatchObject({
          organizationRevision: 1,
          reviewRequirements: { rules: [review] },
          steps,
        });
        expect(yield* goals.get("project-1", taskId)).toMatchObject({ status: "waiting_review" });
        expect(agents.calls.map((input) => input.origin.step)).toEqual([
          "plan",
          "research",
          "proactive",
        ]);
        const planner = agents.calls[0]!.prompt;
        for (const role of roles) expect(planner).toContain(`Work as ${role}`);
        expect(planner).toContain(goal);
        expect(planner).toContain(rootInstructions);
        expect(planner).toContain('"reviewerNodeId":"reviewer"');
        expect(planner).toContain("Approve primary evidence");
        expect(planner).not.toContain("research-only");
        expect(agents.calls[1]?.prompt).toContain(handbook);
        const [receipt] = openGoalStore(db).contextReceipts(taskId);
        expect(receipt).toMatchObject({
          version: 1,
          stage: "plan",
          planningRound: 0,
          organizationRevision: 1,
          attempt: 1,
          model: { instanceId: "provider-1", model: "model-1" },
          requestedSession: "new_thread",
          nativeContext: "unknown",
          budget: {
            assembledChars: planner.length,
            expandedChars: planner.length,
            limitChars: 120_000,
          },
          omitted: [
            {
              source: "role_handbooks",
              chars: reviewer.prompt.length + handbook.length,
              reason: "reserved_for_role_execution",
            },
          ],
        });
        expect(receipt?.budget.remainingChars).toBeGreaterThan(0);
        expect(JSON.stringify(receipt)).not.toContain(rootInstructions);
        expect(JSON.stringify(receipt)).not.toContain(goal);
      }),
    ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
  }),
);

it.effect("blocks planning when expanding multilingual quotes exceeds the send limit", () =>
  Effect.gen(function* () {
    const db = database();
    const quotes = Array.from({ length: 250 }, (_, index) =>
      serializeAssistantCitation({
        version: 1,
        environmentId: EnvironmentId.make("fixture-env"),
        threadId: ThreadId.make("fixture-thread"),
        messageId: MessageId.make(`message-${index}`),
        text: "example",
        start: 0,
        end: 7,
        prefix: "",
        suffix: "",
      }),
    );
    const goal = `保密样例${"汉".repeat(20_000)}${"😀".repeat(20_000)}\n${quotes.join("\n")}`;
    expect(goal.length).toBeLessThan(100_000);
    expect(expandAssistantCitationsForProvider(goal).length).toBeGreaterThan(120_000);
    const agents = scriptedAgents(() => Effect.succeed(null));
    yield* withGoals(
      db,
      agents.service,
      Effect.gen(function* () {
        const goals = yield* WorkbenchGoals;
        const { taskId } = yield* goals.submit("project-1", "admin", {
          goal,
          requestId: "expanded-planning-limit",
        });
        yield* goals.awaitIdle(taskId);
        expect(agents.calls).toHaveLength(0);
        expect(yield* goals.get("project-1", taskId)).toMatchObject({
          status: "failed",
          message: expect.stringContaining("after expanding quotes"),
        });
        const receipts = openGoalStore(db).contextReceipts(taskId);
        expect(receipts).toHaveLength(1);
        const [receipt] = receipts;
        expect(receipt).toMatchObject({
          stage: "plan",
          failure: "input_budget",
          citationCount: 250,
        });
        expect(receipt?.budget.assembledChars).toBeLessThan(120_000);
        expect(receipt?.budget.expandedChars).toBeGreaterThan(120_000);
        expect(receipt?.budget.expandedBytes).toBeGreaterThan(
          receipt!.budget.expandedChars + 79_000,
        );
        expect(receipt?.sources).toContainEqual({
          source: "goal",
          chars: goal.length + "Original goal: ".length,
        });
        expect(JSON.stringify(receipt)).not.toMatch(/保密样例|fixture-thread|message-0|example/);
      }),
    ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
  }),
);

it.effect("shows the provider validation reason on the failed goal", () =>
  Effect.gen(function* () {
    const db = database();
    const detail = "Message exceeds 120,000 characters after expanding quotes.";
    const scripted = scriptedAgents(() => Effect.succeed(null));
    const agents = WorkflowAgents.of({
      ...scripted.service,
      result: () => Effect.succeed({ ending: "failed", detail, reply: "" }),
    });
    yield* withGoals(
      db,
      agents,
      Effect.gen(function* () {
        const goals = yield* WorkbenchGoals;
        const { taskId } = yield* goals.submit("project-1", "admin", {
          goal: "Research",
          requestId: "validation",
        });
        yield* goals.awaitIdle(taskId);
        expect(yield* goals.get("project-1", taskId)).toMatchObject({
          status: "failed",
          message: expect.stringContaining(detail),
        });
      }),
    ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
  }),
);

it.effect(
  "submits one durable goal and synthesizes a formal result through the T3 agent port",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const db = database();
        yield* Effect.addFinalizer(() => Effect.sync(() => db.close()));
        const calls: Array<Parameters<WorkflowAgents["Service"]["start"]>[0]> = [];
        const inputs = new Map<string, Parameters<WorkflowAgents["Service"]["start"]>[0]>();
        const agents = WorkflowAgents.of({
          start: (input) =>
            Effect.sync(() => {
              calls.push(input);
              inputs.set(input.key, input);
              return {
                threadId: input.thread ?? `thread-${input.origin.step}`,
                turnId: input.key,
              };
            }),
          result: (turn) =>
            Effect.sync(() => {
              const input = inputs.get(turn.turnId)!;
              const output =
                input.origin.step === "plan"
                  ? {
                      message: "I will research and draft.",
                      needsInput: false,
                      steps: [
                        {
                          id: "research",
                          nodeId: "research",
                          input: "Find facts",
                          dependsOn: [],
                          expectedOutput: "Facts",
                          taskType: "research",
                        },
                      ],
                    }
                  : input.origin.step === "synthesis"
                    ? "Team conclusion for the original goal."
                    : { needsInput: false, text: "Verified research facts." };
              return {
                ending: "completed" as const,
                detail: "",
                reply: typeof output === "string" ? output : "Plan",
                output,
              };
            }),
          interrupt: () => Effect.succeed("ended" as const),
        });
        yield* withGoals(
          db,
          agents,
          Effect.gen(function* () {
            const service = yield* WorkbenchGoals;
            const first = yield* service.submit("project-1", "admin", {
              goal: "Prepare a hiring recommendation",
              requestId: "request-1",
            });
            const second = yield* service.submit("project-1", "admin", {
              goal: "Prepare a hiring recommendation",
              requestId: "request-1",
            });
            expect(second).toEqual(first);
            yield* service.awaitIdle(first.taskId);
            const task = yield* service.get("project-1", first.taskId);
            expect(task).toMatchObject({
              status: "completed",
              goal: "Prepare a hiring recommendation",
              result: { text: "Team conclusion for the original goal." },
            });
            expect(task.steps).toMatchObject([{ id: "research", status: "succeeded", attempt: 1 }]);
            expect(calls.map((call) => call.origin.step)).toEqual([
              "plan",
              "research",
              "synthesis",
            ]);
            expect(calls[2]?.thread).toBe("thread-plan");
            expect(calls[2]?.prompt).toContain("Verified research facts.");
            expect(
              calls.every((call) => call.project === "t3-project-1" || call.thread !== undefined),
            ).toBe(true);
          }),
        );
      }),
    ),
);

it.effect.each(["unknown step", "blank answer"] as const)(
  "retries an invalid root clarification route (%s) without waking the waiting leaf",
  (invalidRoute) =>
    Effect.gen(function* () {
      const db = database();
      let routes = 0;
      const agents = scriptedAgents((input) =>
        Effect.sync(() => {
          if (input.origin.step === "plan")
            return { message: "Draft", needsInput: false, steps: [plannedStep("draft")] };
          if (input.origin.step === "draft")
            return input.prompt.includes("Budget 42")
              ? { needsInput: false, text: "Report with budget 42" }
              : { needsInput: true, text: "What is the budget?" };
          if (input.origin.step === "clarification-answer")
            return {
              message: "Resume draft",
              answers: [
                {
                  stepId: ++routes === 1 && invalidRoute === "unknown step" ? "unknown" : "draft",
                  input: routes === 1 && invalidRoute === "blank answer" ? " " : "Budget 42",
                },
              ],
            };
          return "Root response";
        }),
      );
      yield* withGoals(
        db,
        agents.service,
        Effect.gen(function* () {
          const goals = yield* WorkbenchGoals;
          const { taskId } = yield* goals.submit("project-1", "admin", {
            goal: "Report",
            requestId: "invalid-route",
          });
          yield* goals.awaitIdle(taskId);
          yield* goals.message("project-1", taskId, "admin", {
            text: "Budget 42",
            requestId: "answer",
          });
          yield* goals.awaitIdle(taskId);
          expect(yield* goals.get("project-1", taskId)).toMatchObject({
            result: null,
            steps: [{ status: "waiting_input", attempt: 1 }],
          });
          expect(agents.calls.filter((call) => call.origin.step === "draft")).toHaveLength(1);
          yield* goals.message("project-1", taskId, "admin", {
            text: "Please retry",
            requestId: "retry-answer",
          });
          yield* goals.awaitIdle(taskId);
          const completed = yield* goals.get("project-1", taskId);
          expect(completed.status, completed.message).toBe("completed");
          expect(routes).toBe(2);
        }),
      ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
    }),
);

it.effect("locks the latest replanned version and hands off exactly one new round", () =>
  Effect.gen(function* () {
    const db = database();
    const agents = scriptedAgents((input) =>
      Effect.succeed(
        input.origin.step === "plan"
          ? {
              message: "Research and draft",
              needsInput: false,
              steps: [plannedStep("research"), plannedStep("draft", ["research"])],
            }
          : input.origin.step === "replan"
            ? {
                message: "Research only",
                needsInput: false,
                steps: [plannedStep("research")],
              }
            : input.origin.step === "draft"
              ? { needsInput: true, text: "What is the budget?" }
              : input.origin.step === "research"
                ? "Verified research"
                : "Formal conclusion",
      ),
    );
    yield* withGoals(
      db,
      agents.service,
      Effect.gen(function* () {
        const goals = yield* WorkbenchGoals;
        const { taskId } = yield* goals.submit("project-1", "admin", {
          goal: "Budget report",
          requestId: "replan-confirm",
        });
        yield* goals.awaitIdle(taskId);
        const before = yield* goals.get("project-1", taskId);
        expect(before).toMatchObject({
          status: "waiting_input",
          steps: [
            { id: "research", attempt: 1, status: "succeeded" },
            { id: "draft", attempt: 1, status: "waiting_input" },
          ],
        });
        const originalVersion = before.execution!.workflowVersionId!;
        const originalRunId = before.execution!.runId!;

        yield* goals.changeTask("project-1", taskId, "admin", {
          requestId: "change-1",
          text: "只做研究",
          materialIds: [],
        });
        yield* goals.awaitIdle(taskId);
        const planned = yield* goals.get("project-1", taskId);
        expect(planned.status).toBe("replanning");
        expect(planned.taskReplan).toMatchObject({
          requestId: "change-1",
          preview: { status: "ready", revision: 1 },
        });
        const versionId = planned.taskReplan!.preview!.planVersionId!;
        expect(versionId).not.toBe(originalVersion);
        expect(yield* goals.pinnedPlan("project-1", taskId, versionId)).toMatchObject({
          versionId,
          steps: [{ id: "research" }],
        });

        // An older version cannot start anything.
        const stale = yield* goals
          .confirmTaskChange("project-1", taskId, "admin", {
            requestId: "confirm-stale",
            planVersionId: originalVersion,
          })
          .pipe(Effect.flip);
        expect(stale).toMatchObject({ code: "stale_version" });

        const confirmed = yield* goals.confirmTaskChange("project-1", taskId, "admin", {
          requestId: "confirm-1",
          planVersionId: versionId,
        });
        expect(confirmed).toMatchObject({
          planVersionId: versionId,
          launch: "stopping",
        });
        // A lost receipt replays the same intent instead of creating a second round.
        expect(
          yield* goals.confirmTaskChange("project-1", taskId, "admin", {
            requestId: "confirm-1",
            planVersionId: versionId,
          }),
        ).toMatchObject({ planVersionId: versionId });

        // Once locked, the old round cannot be restored or changed.
        const cancel = yield* goals
          .cancelTaskChange("project-1", taskId, "admin", { requestId: "change-1" })
          .pipe(Effect.flip);
        expect(cancel).toMatchObject({ code: "replan_locked" });
        const revise = yield* goals
          .changeTask("project-1", taskId, "admin", {
            requestId: "change-2",
            text: "再改一次",
            materialIds: [],
          })
          .pipe(Effect.flip);
        expect(revise).toMatchObject({ code: "replan_locked" });

        yield* goals.awaitIdle(taskId);
        const after = yield* goals.get("project-1", taskId);
        expect(after.rounds).toHaveLength(1);
        expect(after.rounds![0]).toMatchObject({
          planVersionId: originalVersion,
          runId: originalRunId,
          ordinal: 1,
          reason: "replanned",
        });
        expect(after.taskReplan).toBeUndefined();
        const research = after.steps.find((step) => step.id === "research")!;
        expect(research).toMatchObject({ attempt: 2, status: "succeeded" });
        const eventIds = (after.conversation ?? []).map((entry) => entry.id);
        const dispatched = eventIds.find((id) => id.startsWith("replan-dispatch/"));
        const started = eventIds.find((id) => id.startsWith("replan-running/"));
        expect(dispatched).toMatch(/^replan-dispatch\/.+\/research\/2$/u);
        expect(started).toMatch(/^replan-running\/.+\/research\/2$/u);
        expect(dispatched!.split("/")[1]).toBe(started!.split("/")[1]);
        expect(after.steps.map((step) => step.id)).toEqual(["research"]);
        expect(after.steps.some((step) => step.id === "draft")).toBe(false);
        expect(after.replanProgress).toBeUndefined();
        // The old round's plan stays readable through its archived identity.
        expect(yield* goals.pinnedPlan("project-1", taskId, originalVersion)).toMatchObject({
          steps: [{ id: "research" }, { id: "draft" }],
        });
        // A later replay of the same authorization reads back the started receipt.
        expect(
          yield* goals.confirmTaskChange("project-1", taskId, "admin", {
            requestId: "confirm-1",
            planVersionId: versionId,
          }),
        ).toMatchObject({ planVersionId: versionId, launch: "started" });
        expect((yield* goals.get("project-1", taskId)).rounds).toHaveLength(1);
        // The archived round is readable end to end, with its own graph, counts and outputs.
        const archivedRound = (yield* goals.get("project-1", taskId)).rounds![0]!;
        const history = yield* goals.round("project-1", taskId, archivedRound.roundId);
        expect(history).toMatchObject({
          taskId,
          status: "waiting_input",
          steps: [
            { id: "research", attempt: 1, status: "succeeded", output: "Verified research" },
            { id: "draft", attempt: 1, status: "waiting_input" },
          ],
        });
        expect(history.detail).toMatchObject({
          completedSteps: 1,
          totalSteps: 2,
          workflowVersion: originalVersion,
        });
        expect(history.detail!.graph.steps.map((step) => step.id)).toEqual(["research", "draft"]);
        // Reading history never rewrites the current round.
        expect((yield* goals.get("project-1", taskId)).steps.map((step) => step.id)).toEqual([
          "research",
        ]);
        // An unknown or foreign round id is refused.
        expect(
          yield* goals.round("project-1", taskId, "round/not-this-task").pipe(Effect.flip),
        ).toMatchObject({ code: "not_found" });
        // Persisted history is keyed by task+round, so it survives capped metadata.
        openGoalStore(db).mutate(taskId, (goal) => {
          delete goal.rounds;
        });
        expect((yield* goals.get("project-1", taskId)).rounds).toBeUndefined();
        const orphaned = yield* goals.round("project-1", taskId, archivedRound.roundId);
        expect(orphaned.steps[0]).toMatchObject({ id: "research", attempt: 1 });
      }),
    ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
  }),
);

it.effect(
  "registers an ended round and its readable history in one commit, and recovers the failed commit",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const db = database(path.join(root, "round-atomic.sqlite"));
      const agents = scriptedAgents((input) =>
        Effect.succeed(
          input.origin.step === "plan"
            ? {
                message: "Research and draft",
                needsInput: false,
                steps: [plannedStep("research"), plannedStep("draft", ["research"])],
              }
            : input.origin.step === "replan"
              ? {
                  message: "Research only",
                  needsInput: false,
                  steps: [plannedStep("research")],
                }
              : input.origin.step === "draft"
                ? { needsInput: true, text: "What is the budget?" }
                : "Verified research",
        ),
      );
      yield* withGoals(
        db,
        agents.service,
        Effect.gen(function* () {
          const goals = yield* WorkbenchGoals;
          const created = yield* goals.submit("project-1", "admin", {
            goal: "Budget report",
            requestId: "round-atomic",
          });
          yield* goals.awaitIdle(created.taskId);
          yield* goals.changeTask("project-1", created.taskId, "admin", {
            requestId: "change-atomic",
            text: "只做研究",
            materialIds: [],
          });
          yield* goals.awaitIdle(created.taskId);
          const planned = yield* goals.get("project-1", created.taskId);
          const versionId = planned.taskReplan!.preview!.planVersionId!;
          // A snapshot write failure must roll the round registration back with it, so no
          // listed round is ever left without readable history.
          db.exec(
            "CREATE TRIGGER reject_round_snapshot BEFORE INSERT ON workbench_goal_rounds BEGIN SELECT RAISE(ABORT, 'interrupted round commit'); END",
          );
          yield* goals.confirmTaskChange("project-1", created.taskId, "admin", {
            requestId: "confirm-atomic",
            planVersionId: versionId,
          });
          yield* goals.awaitIdle(created.taskId).pipe(Effect.exit);
          expect((yield* goals.get("project-1", created.taskId)).rounds ?? []).toEqual([]);
          db.exec("DROP TRIGGER reject_round_snapshot");
        }),
      ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("reads an ended round's history after a restart", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped();
    const filename = path.join(root, "round-restart.sqlite");
    let db = database(filename);
    const agents = scriptedAgents((input) =>
      Effect.succeed(
        input.origin.step === "plan"
          ? {
              message: "Research and draft",
              needsInput: false,
              steps: [plannedStep("research"), plannedStep("draft", ["research"])],
            }
          : input.origin.step === "replan"
            ? { message: "Research only", needsInput: false, steps: [plannedStep("research")] }
            : input.origin.step === "draft"
              ? { needsInput: true, text: "What is the budget?" }
              : "Verified research",
      ),
    );
    const taskId = yield* withGoals(
      db,
      agents.service,
      Effect.gen(function* () {
        const goals = yield* WorkbenchGoals;
        const created = yield* goals.submit("project-1", "admin", {
          goal: "Budget report",
          requestId: "round-restart",
        });
        yield* goals.awaitIdle(created.taskId);
        yield* goals.changeTask("project-1", created.taskId, "admin", {
          requestId: "change-restart",
          text: "只做研究",
          materialIds: [],
        });
        yield* goals.awaitIdle(created.taskId);
        const planned = yield* goals.get("project-1", created.taskId);
        yield* goals.confirmTaskChange("project-1", created.taskId, "admin", {
          requestId: "confirm-restart",
          planVersionId: planned.taskReplan!.preview!.planVersionId!,
        });
        yield* goals.awaitIdle(created.taskId);
        expect((yield* goals.get("project-1", created.taskId)).rounds).toHaveLength(1);
        return created.taskId;
      }),
    ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
    // A fresh process reads the same durable round and its readable history.
    db = new NodeSqlite.DatabaseSync(filename);
    yield* withGoals(
      db,
      agents.service,
      Effect.gen(function* () {
        const goals = yield* WorkbenchGoals;
        const after = yield* goals.get("project-1", taskId);
        expect(after.rounds).toHaveLength(1);
        const history = yield* goals.round("project-1", taskId, after.rounds![0]!.roundId);
        expect(history.steps[0]).toMatchObject({ id: "research", attempt: 1 });
      }),
    ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("reconstructs a pre-snapshot round only from its pinned plan and provenance result", () =>
  Effect.gen(function* () {
    const db = database();
    const agents = scriptedAgents((input) =>
      Effect.succeed(
        input.origin.step === "plan"
          ? { message: "Leaf work", needsInput: false, steps: [plannedStep("research")] }
          : input.origin.step === "research"
            ? { needsInput: false, text: "Leaf output" }
            : "Root response",
      ),
    );
    yield* withGoals(
      db,
      agents.service,
      Effect.gen(function* () {
        const goals = yield* WorkbenchGoals;
        const created = yield* goals.submit("project-1", "admin", {
          goal: "Report",
          requestId: "round-legacy",
        });
        yield* goals.awaitIdle(created.taskId);
        const completed = yield* goals.get("project-1", created.taskId);
        expect(completed.status, completed.message).toBe("completed");
        expect(completed.result).toMatchObject({ text: "Root response" });
        const planVersionId = completed.execution!.workflowVersionId!;
        // A provisional #32-style round: metadata only, no frozen snapshot row.
        const store = openGoalStore(db);
        store.mutate(created.taskId, (goal) => {
          goal.execution = { ...goal.execution!, workflowVersionId: "goal-plan/current" };
          goal.rounds = [
            {
              roundId: "round/legacy",
              planVersionId,
              endedAt: "2026-01-01T00:00:00.000Z",
              reason: "replanned",
            },
          ];
        });
        store.saveActivity(created.taskId, "leaf/research/1/0/newer", {
          attempt: 1,
          preProviderFailure: { message: "New round failed", time: "2026-01-02T00:00:00.000Z" },
          planVersionId: "goal-plan/current",
        });
        const history = yield* goals.round("project-1", created.taskId, "round/legacy");
        expect(history).toMatchObject({
          roundHistory: "reconstructed",
          steps: [{ id: "research", attempt: 1, status: "succeeded" }],
          result: { text: "Root response" },
          detail: { completedSteps: 1, totalSteps: 1 },
        });
        // The live step output is never borrowed into the reconstructed history.
        expect(openGoalStore(db).get(created.taskId).steps[0]?.output).toBe("Leaf output");
        expect(history.steps[0]).not.toHaveProperty("output");
        expect(history.detail!.graph.steps[0]).toMatchObject({
          id: "research",
          status: "done",
        });
        store.mutate(created.taskId, (goal) => {
          goal.execution = { ...goal.execution!, workflowVersionId: planVersionId };
        });
        const ambiguous = yield* goals.round("project-1", created.taskId, "round/legacy");
        expect(ambiguous).toMatchObject({ roundHistory: "legacy", result: null });
        // With no snapshot and no readable plan, the round is explicitly unavailable.
        store.mutate(created.taskId, (goal) => {
          goal.rounds = [
            {
              roundId: "round/missing",
              planVersionId: "goal-plan/absent",
              endedAt: "2026-01-01T00:00:00.000Z",
              reason: "replanned",
            },
          ];
        });
        expect(
          yield* goals.round("project-1", created.taskId, "round/missing").pipe(Effect.flip),
        ).toMatchObject({ code: "not_found" });
      }),
    ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
  }),
);

it.effect("marks a pre-snapshot round irrecoverable when it has no persisted provenance", () =>
  Effect.gen(function* () {
    const db = database();
    const agents = scriptedAgents((input) =>
      Effect.succeed(
        input.origin.step === "plan"
          ? {
              message: "Research and draft",
              needsInput: false,
              steps: [plannedStep("research"), plannedStep("draft", ["research"])],
            }
          : input.origin.step === "draft"
            ? { needsInput: true, text: "What is the budget?" }
            : "Verified research",
      ),
    );
    yield* withGoals(
      db,
      agents.service,
      Effect.gen(function* () {
        const goals = yield* WorkbenchGoals;
        const created = yield* goals.submit("project-1", "admin", {
          goal: "Report",
          requestId: "round-irrecoverable",
        });
        yield* goals.awaitIdle(created.taskId);
        const pending = yield* goals.get("project-1", created.taskId);
        expect(pending.status).toBe("waiting_input");
        expect(pending.result).toBeNull();
        const planVersionId = pending.execution!.workflowVersionId!;
        openGoalStore(db).mutate(created.taskId, (goal) => {
          goal.rounds = [
            {
              roundId: "round/irrecoverable",
              planVersionId,
              endedAt: "2026-01-01T00:00:00.000Z",
              reason: "replanned",
            },
          ];
        });
        const history = yield* goals.round("project-1", created.taskId, "round/irrecoverable");
        expect(history).toMatchObject({
          roundHistory: "legacy",
          result: null,
          detail: { completedSteps: 0, totalSteps: 2 },
        });
        expect(history.steps.map((step) => step.status)).toEqual(["pending", "pending"]);
        expect(history.roundSignOffs ?? []).toEqual([]);
      }),
    ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
  }),
);

it.live("reuses the round when the workflow could not be allocated on first handoff", () => {
  const db = database();
  const agents = scriptedAgents((input) =>
    Effect.succeed(
      input.origin.step === "plan"
        ? {
            message: "Research and draft",
            needsInput: false,
            steps: [plannedStep("research"), plannedStep("draft", ["research"])],
          }
        : input.origin.step === "replan"
          ? { message: "Research only", needsInput: false, steps: [plannedStep("research")] }
          : input.origin.step === "draft"
            ? { needsInput: true, text: "What is the budget?" }
            : input.origin.step === "research"
              ? "Verified research"
              : "Formal conclusion",
    ),
  );
  let failBeforeAllocation = true;
  const roundStarts: string[] = [];
  const cancelled: string[] = [];
  return withGoals(
    db,
    agents.service,
    Effect.gen(function* () {
      const goals = yield* WorkbenchGoals;
      const { taskId } = yield* goals.submit("project-1", "admin", {
        goal: "Budget report",
        requestId: "before-allocation",
      });
      yield* goals.awaitIdle(taskId);
      const before = yield* goals.get("project-1", taskId);
      const oldRunId = before.execution!.runId!;
      yield* goals.changeTask("project-1", taskId, "admin", {
        requestId: "before-change",
        text: "只做研究",
        materialIds: [],
      });
      yield* goals.awaitIdle(taskId);
      const versionId = (yield* goals.get("project-1", taskId)).taskReplan!.preview!.planVersionId!;
      yield* goals.confirmTaskChange("project-1", taskId, "admin", {
        requestId: "before-confirm",
        planVersionId: versionId,
      });
      yield* goals.awaitIdle(taskId);
      const failed = yield* goals.get("project-1", taskId);
      expect(failed.taskReplan).toMatchObject({
        pause: "paused",
        confirmation: { launch: "failed" },
      });
      expect(failed.replanProgress).toBe("failed");
      expect(roundStarts).toHaveLength(1);
      expect(failed.rounds).toHaveLength(1);

      failBeforeAllocation = false;
      const retry = yield* goals.confirmTaskChange("project-1", taskId, "admin", {
        requestId: "before-confirm",
        planVersionId: versionId,
      });
      expect(retry.launch).toBe("starting");
      yield* goals.awaitIdle(taskId);
      const after = yield* goals.get("project-1", taskId);
      expect(after.status).not.toBe("cancelled");
      expect(after.rounds).toHaveLength(1);
      expect(after.rounds![0]!.runId).toBe(oldRunId);
      expect(roundStarts).toHaveLength(2);
      expect(roundStarts[0]).toBe(roundStarts[1]);
      expect(cancelled).toContain(oldRunId);
      expect(cancelled).not.toContain(after.execution!.runId);
    }),
    undefined,
    providers,
    [1, 2],
    (service) =>
      Workflows.Workflows.of({
        ...service,
        start: (name, input, options) => {
          if (options.idempotencyKey?.includes("/replan-round/")) {
            roundStarts.push(options.idempotencyKey);
            if (failBeforeAllocation)
              return Effect.fail(
                new Workflows.WorkflowInputError({
                  problem: "Controlled start failure before allocation.",
                }),
              );
          }
          return service.start(name, input, options);
        },
        cancel: (runId, reason) => {
          cancelled.push(runId);
          return service.cancel(runId, reason);
        },
      }),
  ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
});
it.live(
  "reuses exact stop proof after old-run pruning and retries the same allocated round",
  () => {
    const db = database();
    const agents = scriptedAgents((input) =>
      Effect.succeed(
        input.origin.step === "plan"
          ? {
              message: "Research and draft",
              needsInput: false,
              steps: [plannedStep("research"), plannedStep("draft", ["research"])],
            }
          : input.origin.step === "replan"
            ? { message: "Research only", needsInput: false, steps: [plannedStep("research")] }
            : input.origin.step === "draft"
              ? { needsInput: true, text: "What is the budget?" }
              : input.origin.step === "research"
                ? "Verified research"
                : "Formal conclusion",
      ),
    );
    let oldRunId = "";
    let failNextNewGet = false;
    let hideOldRun = false;
    let missingOldReads = 0;
    const roundKeys: string[] = [];
    const cancelled: string[] = [];
    return withGoals(
      db,
      agents.service,
      Effect.gen(function* () {
        const goals = yield* WorkbenchGoals;
        const { taskId } = yield* goals.submit("project-1", "admin", {
          goal: "Budget report",
          requestId: "after-allocation",
        });
        yield* goals.awaitIdle(taskId);
        oldRunId = (yield* goals.get("project-1", taskId)).execution!.runId!;
        yield* goals.changeTask("project-1", taskId, "admin", {
          requestId: "after-change",
          text: "只做研究",
          materialIds: [],
        });
        yield* goals.awaitIdle(taskId);
        const paused = yield* goals.get("project-1", taskId);
        expect(paused.taskReplan).toMatchObject({ pause: "paused", pausedRunId: oldRunId });
        const versionId = paused.taskReplan!.preview!.planVersionId!;
        hideOldRun = true;
        failNextNewGet = true;
        yield* goals.confirmTaskChange("project-1", taskId, "admin", {
          requestId: "after-confirm",
          planVersionId: versionId,
        });
        yield* goals.awaitIdle(taskId);
        const failed = yield* goals.get("project-1", taskId);
        expect(failed.taskReplan).toMatchObject({
          pause: "paused",
          confirmation: { launch: "failed", oldRunId },
        });
        expect(failed.replanProgress).toBe("failed");
        const allocated = failed.execution!.runId!;
        expect(allocated).not.toBe(oldRunId);
        const roundKey = failed.taskReplan!.confirmation!.roundKey;
        expect(roundKey).toBeDefined();
        expect(missingOldReads).toBeGreaterThan(0);
        const oldReadsBeforeRetry = missingOldReads;

        const retry = yield* goals.confirmTaskChange("project-1", taskId, "admin", {
          requestId: "after-confirm",
          planVersionId: versionId,
        });
        expect(retry.launch).toBe("starting");
        yield* goals.awaitIdle(taskId);
        const after = yield* goals.get("project-1", taskId);
        expect(after.status).not.toBe("cancelled");
        expect(after.execution!.runId).toBe(allocated);
        expect(after.rounds).toHaveLength(1);
        expect(after.rounds![0]!.runId).toBe(oldRunId);
        expect(roundKeys).toHaveLength(2);
        expect(roundKeys[0]).toBe(roundKey);
        expect(roundKeys[1]).toBe(roundKey);
        expect(cancelled).toContain(oldRunId);
        expect(cancelled).not.toContain(allocated);
        expect(missingOldReads).toBe(oldReadsBeforeRetry);
      }),
      undefined,
      providers,
      [1, 2],
      (service) =>
        Workflows.Workflows.of({
          ...service,
          start: (name, input, options) => {
            if (options.idempotencyKey?.includes("/replan-round/"))
              roundKeys.push(options.idempotencyKey);
            return service.start(name, input, options);
          },
          cancel: (runId, reason) => {
            cancelled.push(runId);
            return service.cancel(runId, reason);
          },
          get: (runId) => {
            if (hideOldRun && runId === oldRunId) {
              missingOldReads += 1;
              return Effect.fail(new Workflows.WorkflowRunNotFoundError({ runId }));
            }
            if (failNextNewGet && runId !== oldRunId) {
              failNextNewGet = false;
              return Effect.fail(new Workflows.WorkflowRunNotFoundError({ runId }));
            }
            return service.get(runId);
          },
        }),
    ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
  },
);
it.effect("shows the new round at 0/N before its first step settles", () => {
  const db = database();
  const started = Deferred.makeUnsafe<void>();
  const release = Deferred.makeUnsafe<void>();
  let nativeStarted = false;
  let researchResults = 0;
  const base = scriptedAgents((input) => {
    if (input.origin.step === "research") {
      researchResults += 1;
      return researchResults >= 2
        ? Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as("Verified research"),
          )
        : Effect.succeed("Verified research");
    }
    return Effect.succeed(
      input.origin.step === "plan"
        ? {
            message: "Research and draft",
            needsInput: false,
            steps: [plannedStep("research"), plannedStep("draft", ["research"])],
          }
        : input.origin.step === "replan"
          ? { message: "Research only", needsInput: false, steps: [plannedStep("research")] }
          : input.origin.step === "draft"
            ? { needsInput: true, text: "What is the budget?" }
            : "Formal conclusion",
    );
  });
  const agents = WorkflowAgents.of({
    ...base.service,
    providerStarted: () => Effect.sync(() => nativeStarted),
  });
  return withGoals(
    db,
    agents,
    Effect.gen(function* () {
      const goals = yield* WorkbenchGoals;
      const { taskId } = yield* goals.submit("project-1", "admin", {
        goal: "Budget report",
        requestId: "zero-of-n",
      });
      yield* goals.awaitIdle(taskId);
      yield* goals.changeTask("project-1", taskId, "admin", {
        requestId: "zero-change",
        text: "只做研究",
        materialIds: [],
      });
      yield* goals.awaitIdle(taskId);
      const versionId = (yield* goals.get("project-1", taskId)).taskReplan!.preview!.planVersionId!;
      yield* goals.confirmTaskChange("project-1", taskId, "admin", {
        requestId: "zero-confirm",
        planVersionId: versionId,
      });
      yield* Deferred.await(started);
      const before = yield* goals.get("project-1", taskId);
      expect(before.execution!.workflowVersionId).toBe(versionId);
      // The taskReplan record is gone by now; progress must still be observable.
      expect(before.taskReplan).toBeUndefined();
      expect(before.replanProgress).toBe("dispatched");
      nativeStarted = true;
      expect((yield* goals.get("project-1", taskId)).replanProgress).toBe("running");
      expect(before.detail).toMatchObject({
        completedSteps: 0,
        totalSteps: 1,
      });
      expect(before.steps).toMatchObject([{ id: "research", status: "running" }]);
      yield* Deferred.succeed(release, undefined);
      yield* goals.awaitIdle(taskId);
      const after = yield* goals.get("project-1", taskId);
      expect(after.detail).toMatchObject({ completedSteps: 1, totalSteps: 1 });
      expect(after.steps).toMatchObject([{ id: "research", status: "succeeded" }]);
    }),
  ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
});
it.live("resumes a persisted stopping confirmation after recreating the layers", () => {
  const path = `${process.env.TMPDIR ?? "/tmp"}/t3-goal-restart-${process.pid}.sqlite`;
  const db = database(path);
  const agents = scriptedAgents((input) =>
    Effect.succeed(
      input.origin.step === "plan"
        ? {
            message: "Research and draft",
            needsInput: false,
            steps: [plannedStep("research"), plannedStep("draft", ["research"])],
          }
        : input.origin.step === "replan"
          ? { message: "Research only", needsInput: false, steps: [plannedStep("research")] }
          : input.origin.step === "draft"
            ? { needsInput: true, text: "What is the budget?" }
            : input.origin.step === "research"
              ? "Verified research"
              : "Formal conclusion",
    ),
  );
  let taskId = "";
  let oldRunId = "";
  let versionId = "";
  const first = withGoals(
    db,
    agents.service,
    Effect.gen(function* () {
      const goals = yield* WorkbenchGoals;
      const submitted = yield* goals.submit("project-1", "admin", {
        goal: "Budget report",
        requestId: "restart-stopping",
      });
      taskId = submitted.taskId;
      yield* goals.awaitIdle(taskId);
      const before = yield* goals.get("project-1", taskId);
      oldRunId = before.execution!.runId!;
      yield* goals.changeTask("project-1", taskId, "admin", {
        requestId: "restart-change",
        text: "只做研究",
        materialIds: [],
      });
      yield* goals.awaitIdle(taskId);
      versionId = (yield* goals.get("project-1", taskId)).taskReplan!.preview!.planVersionId!;
    }),
  );
  return first.pipe(
    Effect.andThen(
      Effect.sync(() => {
        // Persist exactly the state left after confirmation, before the stop gate ran.
        openGoalStore(db).mutate(taskId, (state) => {
          state.status = "replanning";
          state.taskReplan = {
            ...state.taskReplan!,
            pause: "paused",
            confirmation: {
              requestId: "restart-confirm",
              planVersionId: versionId,
              actorId: "admin",
              confirmedAt: "2024-01-01T00:00:30.000Z",
              launch: "stopping",
              oldRunId,
            },
          };
        });
      }).pipe(
        Effect.andThen(
          withGoals(
            db,
            agents.service,
            Effect.gen(function* () {
              const goals = yield* WorkbenchGoals;
              yield* goals.awaitIdle(taskId);
              const after = yield* goals.get("project-1", taskId);
              expect(after.status).not.toBe("replanning");
              expect(after.taskReplan).toBeUndefined();
              expect(after.rounds).toHaveLength(1);
              expect(after.rounds![0]!.runId).toBe(oldRunId);
              expect(after.steps).toMatchObject([{ id: "research", attempt: 2 }]);
            }),
          ),
        ),
      ),
    ),
    Effect.ensuring(
      Effect.sync(() => {
        db.close();
      }),
    ),
  );
});

it.live("keeps an unconfirmed pause dormant and a failed confirmation waiting for retry", () => {
  const path = `${process.env.TMPDIR ?? "/tmp"}/t3-goal-failed-${process.pid}.sqlite`;
  const db = database(path);
  const agents = scriptedAgents((input) =>
    Effect.succeed(
      input.origin.step === "plan"
        ? {
            message: "Research and draft",
            needsInput: false,
            steps: [plannedStep("research"), plannedStep("draft", ["research"])],
          }
        : input.origin.step === "replan"
          ? { message: "Research only", needsInput: false, steps: [plannedStep("research")] }
          : input.origin.step === "draft"
            ? { needsInput: true, text: "What is the budget?" }
            : input.origin.step === "research"
              ? "Verified research"
              : "Formal conclusion",
    ),
  );
  let taskId = "";
  let versionId = "";
  let failStart = true;
  const runFirst = withGoals(
    db,
    agents.service,
    Effect.gen(function* () {
      const goals = yield* WorkbenchGoals;
      const submitted = yield* goals.submit("project-1", "admin", {
        goal: "Budget report",
        requestId: "restart-dormant",
      });
      taskId = submitted.taskId;
      yield* goals.awaitIdle(taskId);
      yield* goals.changeTask("project-1", taskId, "admin", {
        requestId: "dormant-change",
        text: "只做研究",
        materialIds: [],
      });
      yield* goals.awaitIdle(taskId);
      versionId = (yield* goals.get("project-1", taskId)).taskReplan!.preview!.planVersionId!;
    }),
    undefined,
    providers,
    [1, 2],
  );
  return runFirst.pipe(
    Effect.andThen(
      withGoals(
        db,
        agents.service,
        Effect.gen(function* () {
          const goals = yield* WorkbenchGoals;
          // An unconfirmed pause has no accepted launch intent and must stay dormant.
          yield* goals.awaitIdle(taskId);
          const dormant = yield* goals.get("project-1", taskId);
          expect(dormant).toMatchObject({ status: "replanning" });
          expect(dormant.rounds).toBeUndefined();
          expect(dormant.taskReplan).toMatchObject({ preview: { planVersionId: versionId } });

          yield* goals.confirmTaskChange("project-1", taskId, "admin", {
            requestId: "dormant-confirm",
            planVersionId: versionId,
          });
          yield* goals.awaitIdle(taskId);
          const failed = yield* goals.get("project-1", taskId);
          expect(failed.taskReplan).toMatchObject({ confirmation: { launch: "failed" } });
          const rounds = failed.rounds?.length;
          const runId = failed.execution!.runId;

          // A restart never auto-retries a failed confirmation.
          yield* goals.awaitIdle(taskId);
          const stillFailed = yield* goals.get("project-1", taskId);
          expect(stillFailed.taskReplan).toMatchObject({ confirmation: { launch: "failed" } });
          expect(stillFailed.rounds?.length).toBe(rounds);
          expect(stillFailed.execution!.runId).toBe(runId);
          expect(failStart).toBe(true);
        }),
        undefined,
        providers,
        [1, 2],
        (service) =>
          Workflows.Workflows.of({
            ...service,
            start: (name, input, options) =>
              options.idempotencyKey?.includes("/replan-round/")
                ? Effect.fail(
                    new Workflows.WorkflowInputError({ problem: "Controlled start failure." }),
                  )
                : service.start(name, input, options),
          }),
      ),
    ),
    Effect.ensuring(Effect.sync(() => db.close())),
  );
});
it.live("keeps the pinned organization when a newer live revision appears before confirm", () => {
  const db = database();
  const agents = scriptedAgents((input) =>
    Effect.succeed(
      input.origin.step === "plan"
        ? {
            message: "Research and draft",
            needsInput: false,
            steps: [plannedStep("research"), plannedStep("draft", ["research"])],
          }
        : input.origin.step === "replan"
          ? { message: "Research only", needsInput: false, steps: [plannedStep("research")] }
          : input.origin.step === "draft"
            ? { needsInput: true, text: "What is the budget?" }
            : input.origin.step === "research"
              ? "Verified research"
              : "Formal conclusion",
    ),
  );
  return withGoals(
    db,
    agents.service,
    Effect.gen(function* () {
      const goals = yield* WorkbenchGoals;
      const { taskId } = yield* goals.submit("project-1", "admin", {
        goal: "Budget report",
        requestId: "pinned-org",
      });
      yield* goals.awaitIdle(taskId);
      yield* goals.changeTask("project-1", taskId, "admin", {
        requestId: "pinned-change",
        text: "只做研究",
        materialIds: [],
      });
      yield* goals.awaitIdle(taskId);
      const versionId = (yield* goals.get("project-1", taskId)).taskReplan!.preview!.planVersionId!;
      db.prepare("INSERT INTO workbench_organization_revisions VALUES (?, ?, ?)").run(
        "team-1",
        2,
        JSON.stringify({
          organization: {
            rootNodeId: "root",
            nodes: [node("root", []), node("research", ["root"])],
          },
        }),
      );
      yield* goals.confirmTaskChange("project-1", taskId, "admin", {
        requestId: "pinned-confirm",
        planVersionId: versionId,
      });
      yield* goals.awaitIdle(taskId);
      const after = yield* goals.get("project-1", taskId);
      expect(after.status).not.toBe("cancelled");
      expect(after.rounds).toHaveLength(1);
      expect((yield* goals.pinnedPlan("project-1", taskId, versionId)).organizationRevision).toBe(
        1,
      );
      expect(after.steps).toMatchObject([{ id: "research", attempt: 2, status: "succeeded" }]);
    }),
  ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
});
it.live("turns a starting-branch repair failure into a retryable launch failure", () => {
  const db = database();
  const agents = scriptedAgents((input) =>
    Effect.succeed(
      input.origin.step === "plan"
        ? {
            message: "Research and draft",
            needsInput: false,
            steps: [plannedStep("research"), plannedStep("draft", ["research"])],
          }
        : input.origin.step === "replan"
          ? { message: "Research only", needsInput: false, steps: [plannedStep("research")] }
          : input.origin.step === "draft"
            ? { needsInput: true, text: "What is the budget?" }
            : input.origin.step === "research"
              ? "Verified research"
              : "Formal conclusion",
    ),
  );
  return withGoals(
    db,
    agents.service,
    Effect.gen(function* () {
      const goals = yield* WorkbenchGoals;
      const { taskId } = yield* goals.submit("project-1", "admin", {
        goal: "Budget report",
        requestId: "repair-failure",
      });
      yield* goals.awaitIdle(taskId);
      const oldRunId = (yield* goals.get("project-1", taskId)).execution!.runId!;
      yield* goals.changeTask("project-1", taskId, "admin", {
        requestId: "repair-change",
        text: "只做研究",
        materialIds: [],
      });
      yield* goals.awaitIdle(taskId);
      const versionId = (yield* goals.get("project-1", taskId)).taskReplan!.preview!.planVersionId!;
      openGoalStore(db).mutate(taskId, (state) => {
        state.status = "queued";
        state.taskReplan = {
          ...state.taskReplan!,
          pause: "paused",
          confirmation: {
            requestId: "repair-confirm",
            planVersionId: versionId,
            actorId: "admin",
            confirmedAt: "2024-01-01T00:00:30.000Z",
            launch: "starting",
            roundKey: `${"replan-round"}/repair`,
            oldRunId,
          },
        };
      });
      db.prepare("DELETE FROM workbench_reviews WHERE task_id = ?").run(taskId);
      db.prepare("DELETE FROM workbench_review_consumptions WHERE task_id = ?").run(taskId);
      db.prepare("DELETE FROM workbench_review_attempts WHERE task_id = ?").run(taskId);
      db.prepare("DELETE FROM workbench_review_tasks WHERE task_id = ?").run(taskId);
      yield* goals.confirmTaskChange("project-1", taskId, "admin", {
        requestId: "repair-confirm",
        planVersionId: versionId,
      });
      yield* goals.awaitIdle(taskId);
      const failed = yield* goals.get("project-1", taskId);
      expect(failed.status).not.toBe("failed");
      expect(failed.taskReplan).toMatchObject({
        confirmation: { launch: "failed" },
      });
      const retry = yield* goals.confirmTaskChange("project-1", taskId, "admin", {
        requestId: "repair-confirm",
        planVersionId: versionId,
      });
      expect(retry.launch).toBe("starting");
    }),
  ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
});
it.live("resumes persisted preview planning without a new = after restart", () => {
  const path = `${process.env.TMPDIR ?? "/tmp"}/t3-goal-planning-${process.pid}.sqlite`;
  const db = database(path);
  const agents = scriptedAgents((input) =>
    Effect.succeed(
      input.origin.step === "plan"
        ? {
            message: "Research and draft",
            needsInput: false,
            steps: [plannedStep("research"), plannedStep("draft", ["research"])],
          }
        : input.origin.step === "replan"
          ? { message: "Research only", needsInput: false, steps: [plannedStep("research")] }
          : input.origin.step === "draft"
            ? { needsInput: true, text: "What is the budget?" }
            : input.origin.step === "research"
              ? "Verified research"
              : "Formal conclusion",
    ),
  );
  let taskId = "";
  const first = withGoals(
    db,
    agents.service,
    Effect.gen(function* () {
      const goals = yield* WorkbenchGoals;
      const submitted = yield* goals.submit("project-1", "admin", {
        goal: "Budget report",
        requestId: "restart-planning",
      });
      taskId = submitted.taskId;
      yield* goals.awaitIdle(taskId);
      yield* goals.changeTask("project-1", taskId, "admin", {
        requestId: "planning-change",
        text: "只做研究",
        materialIds: [],
      });
      yield* goals.awaitIdle(taskId);
    }),
  );
  return first.pipe(
    Effect.andThen(
      Effect.sync(() => {
        openGoalStore(db).mutate(taskId, (state) => {
          state.status = "replanning";
          state.taskReplan = {
            ...state.taskReplan!,
            preview: { revision: state.taskReplan!.revisions, status: "planning" },
          };
          delete state.replanPreview;
        });
      }).pipe(
        Effect.andThen(
          withGoals(
            db,
            agents.service,
            Effect.gen(function* () {
              const goals = yield* WorkbenchGoals;
              yield* goals.wakePending;
              yield* goals.awaitIdle(taskId);
              const after = yield* goals.get("project-1", taskId);
              expect(after.taskReplan).toMatchObject({
                preview: { status: "ready", revision: 1 },
              });
              expect(after.taskReplan!.preview!.planVersionId).toBeDefined();
            }),
          ),
        ),
      ),
    ),
    Effect.ensuring(
      Effect.sync(() => {
        db.close();
      }),
    ),
  );
});
it.live("recovers an offline provider on the new round's step without another round", () => {
  const db = database();
  const base = scriptedAgents((input) =>
    Effect.succeed(
      input.origin.step === "plan"
        ? {
            message: "Research and draft",
            needsInput: false,
            steps: [plannedStep("research"), plannedStep("draft", ["research"])],
          }
        : input.origin.step === "replan"
          ? { message: "Research only", needsInput: false, steps: [plannedStep("research")] }
          : input.origin.step === "draft"
            ? { needsInput: true, text: "What is the budget?" }
            : input.origin.step === "research"
              ? "Verified research"
              : "Formal conclusion",
    ),
  );
  let researchResults = 0;
  const agents = WorkflowAgents.of({
    ...base.service,
    // Accepted launch, then the provider turn dies before reporting a native start.
    result: (turn) =>
      base.inputs.get(turn.turnId)?.origin.step === "research" && researchResults++ === 1
        ? Effect.succeed({
            ending: "failed" as const,
            detail: "Agent offline",
            reply: "",
            usage: { kind: "unknown" as const },
          })
        : base.service.result(turn),
  });
  return withGoals(
    db,
    agents,
    Effect.gen(function* () {
      const goals = yield* WorkbenchGoals;
      const { taskId } = yield* goals.submit("project-1", "admin", {
        goal: "Budget report",
        requestId: "offline-after-handoff",
      });
      yield* goals.awaitIdle(taskId);
      yield* goals.changeTask("project-1", taskId, "admin", {
        requestId: "offline-change",
        text: "只做研究",
        materialIds: [],
      });
      yield* goals.awaitIdle(taskId);
      const versionId = (yield* goals.get("project-1", taskId)).taskReplan!.preview!.planVersionId!;
      yield* goals.confirmTaskChange("project-1", taskId, "admin", {
        requestId: "offline-confirm",
        planVersionId: versionId,
      });
      yield* goals.awaitIdle(taskId);
      const failed = yield* goals.get("project-1", taskId);
      expect(failed.taskReplan).toBeUndefined();
      expect(failed.rounds).toHaveLength(1);
      expect(failed.execution!.workflowVersionId).toBe(versionId);
      expect(failed.steps).toMatchObject([{ id: "research", status: "failed" }]);
      const failedEvents = (failed.conversation ?? []).map((entry) => entry.id);
      expect(failedEvents.some((id) => id.startsWith("replan-dispatch/"))).toBe(true);
      expect(failedEvents.some((id) => id.startsWith("replan-running/"))).toBe(false);
      expect(
        openGoalStore(db).leafActivity(taskId, "research", failed.steps[0]!.attempt)?.activity
          .providerStartedAt,
      ).toBeUndefined();

      yield* goals.adjust(
        "project-1",
        taskId,
        "admin",
        {
          requestId: "offline-retry",
          action: "retry",
          stepId: "research",
          attempt: failed.steps[0]!.attempt,
          nodeId: "research",
          planVersionId: versionId,
          text: "retry the offline step",
        },
        { allowMaterials: false },
      );
      yield* goals.awaitIdle(taskId);
      const recovered = yield* goals.get("project-1", taskId);
      expect(recovered.status).not.toBe("failed");
      expect(recovered.rounds).toHaveLength(1);
      expect(recovered.execution!.workflowVersionId).toBe(versionId);
      expect(recovered.steps).toMatchObject([
        { id: "research", status: "succeeded", attempt: failed.steps[0]!.attempt + 1 },
      ]);
      const recoveredEvents = (recovered.conversation ?? []).map((entry) => entry.id);
      expect(
        recoveredEvents.some(
          (id) =>
            id.startsWith("replan-running/") &&
            id.endsWith(`/research/${failed.steps[0]!.attempt + 1}`),
        ),
      ).toBe(true);
      expect(
        openGoalStore(db).leafActivity(taskId, "research", failed.steps[0]!.attempt + 1)?.activity
          .providerStartedAt,
      ).toBe("2026-12-03T00:00:00.000Z");
    }),
  ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
});
