import * as NodeSqlite from "node:sqlite";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Fiber from "effect/Fiber";
import * as Deferred from "effect/Deferred";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { WorkflowAgents } from "../workflows/WorkflowAgents.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { WorkbenchGoals, layer } from "./WorkbenchGoals.ts";
import { ProjectId } from "@t3tools/contracts";
import { GoalProject } from "./goalProjectLocation.ts";
import { GoalDatabase } from "./WorkbenchGoalStore.ts";
import { createWorkbenchReviewSqliteStore } from "../../../../packages/workbench-adapters/src/sqlite/workbenchReviewSqliteStore.ts";
import { createWorkbenchReviewService } from "../../../../packages/workbench-core/src/tasks/workbenchReviewService.ts";

const node = (id: string, parentIds: string[]) => ({
  id,
  parentIds,
  name: id,
  type: "role",
  responsibility: `Work as ${id}`,
  assignee: { kind: "agent", instanceId: "provider-1" },
  prompt: "",
  tools: [],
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

const providers = Layer.mock(ProviderRegistry)({
  getProviders: Effect.succeed([
    {
      instanceId: "provider-1",
      enabled: true,
      installed: true,
      auth: { status: "authenticated" },
      status: "ready",
      availability: "available",
      models: [{ slug: "model-1", name: "Model 1", isCustom: false, capabilities: null }],
    } as never,
  ]),
});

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
          ...(output === null ? {} : { output: output as import("effect/Schema").Json }),
        })),
      ),
    interrupt: () => Effect.succeed("ended" as const),
  });
  return { calls, service };
};

const withGoals = <Value, Error>(
  db: NodeSqlite.DatabaseSync,
  agents: WorkflowAgents["Service"],
  test: Effect.Effect<Value, Error, WorkbenchGoals | Scope.Scope>,
) =>
  Effect.scoped(
    test.pipe(
      Effect.provide(
        layer.pipe(
          Layer.provide(
            Layer.succeed(GoalProject, {
              resolve: () => Effect.succeed(ProjectId.make("t3-project-1")),
            }),
          ),
          Layer.provide(Layer.succeed(GoalDatabase, { database: db })),
          Layer.provide(Layer.succeed(WorkflowAgents, agents)),
          Layer.provide(providers),
          Layer.provide(NodeServices.layer),
        ),
      ),
    ),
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
      yield* withGoals(
        db,
        agents.service,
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
          failDraft = false;
          db.prepare(
            "UPDATE workbench_projects SET team_id = NULL, work_directory = NULL WHERE id = ?",
          ).run("project-1");
          yield* goals.message("project-1", taskId, "admin", {
            text: "Retry the failed branch",
            requestId: "retry",
          });
          yield* goals.awaitIdle(taskId);
          const completed = yield* goals.get("project-1", taskId);
          expect(completed.status).toBe("completed");
          expect(completed.steps).toMatchObject([
            { id: "research", attempt: 1 },
            { id: "draft", attempt: 2 },
          ]);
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

it.effect(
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
        let interrupted = true;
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
            taskId = (yield* goals.submit("project-1", "admin", {
              goal: "Recovery report",
              requestId: "restart",
            })).taskId;
            yield* Deferred.await(startedDraft);
          }),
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
            expect(yield* goals.get("project-1", taskId)).toMatchObject({
              status: "completed",
              result: { text: "synthesis durable output" },
            });
            expect(agents.calls.filter((item) => item.origin.step === "plan")).toHaveLength(1);
            expect(agents.calls.filter((item) => item.origin.step === "research")).toHaveLength(1);
            expect(agents.calls.filter((item) => item.origin.step === "draft")).toHaveLength(1);
            expect(
              yield* goals.submit("project-1", "admin", {
                goal: "Recovery report",
                requestId: "restart",
              }),
            ).toEqual({ taskId });
          }),
        ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "asks for missing input in the root thread and idempotently delivers the user's answer there",
  () =>
    Effect.gen(function* () {
      const db = database();
      let planning = 0;
      const agents = scriptedAgents((input) =>
        Effect.sync(() => {
          if (input.origin.step === "plan")
            return ++planning === 1
              ? { message: "Which location are we hiring for?", needsInput: true, steps: [] }
              : {
                  message: "I will research Shanghai",
                  needsInput: false,
                  steps: [plannedStep("research")],
                };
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
          expect(yield* goals.get("project-1", taskId)).toMatchObject({ status: "completed" });
          yield* goals.message("project-1", taskId, "admin", {
            text: "Shanghai",
            requestId: "answer",
          });
          yield* goals.awaitIdle(taskId);
          expect(agents.calls.filter((item) => item.origin.step === "plan")).toHaveLength(2);
          expect(agents.calls[1]?.thread).toBe("thread-plan");
          expect(agents.calls[1]?.prompt).toContain("Shanghai");
          expect(
            yield* goals
              .message("project-1", taskId, "admin", { text: "Beijing", requestId: "answer" })
              .pipe(Effect.flip),
          ).toMatchObject({ status: 409 });
        }),
      ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
    }),
);

it.effect(
  "does not execute downstream or synthesize until human reviews approve the current attempt",
  () =>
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
                    taskType: "research",
                    reviewerNodeId: "reviewer",
                    required: true,
                  },
                ],
              },
              node("draft", ["root"]),
              reviewer,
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
            : `${input.origin.step} reviewed output`,
        ),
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
          });
          expect(agents.calls.map((item) => item.origin.step)).toEqual(["plan", "research"]);
          const reviews = createWorkbenchReviewService({
            store: createWorkbenchReviewSqliteStore(db),
          });
          const entry = reviews.listOpenReviews({ reviewerId: "review-owner" })[0]!;
          reviews.decideReview(
            {
              ...entry,
              decision: "return",
              reason: "Check the sources",
              returnToStepId: "research",
              requestId: "return-1",
            },
            { actorId: "deputy" },
          );
          yield* goals.wakePending;
          yield* goals.awaitIdle(taskId);
          expect(yield* goals.get("project-1", taskId)).toMatchObject({
            status: "waiting_review",
            steps: [{ id: "research", attempt: 2 }, { id: "draft" }],
          });
          const next = reviews.listOpenReviews()[0]!;
          reviews.decideReview(
            { ...next, decision: "approve", requestId: "approve-2" },
            { actorId: "deputy" },
          );
          yield* goals.wakePending;
          yield* goals.awaitIdle(taskId);
          expect(yield* goals.get("project-1", taskId)).toMatchObject({ status: "completed" });
          expect(agents.calls.filter((item) => item.origin.step === "draft")).toHaveLength(1);
          expect(reviews.getReviewHistory({ taskId, stepId: next.stepId })).toMatchObject([
            {
              status: "returned",
              reason: "Check the sources",
              decidedByActorId: "deputy",
              assignedReviewerId: "review-owner",
            },
            { status: "approved", decidedByActorId: "deputy", assignedReviewerId: "review-owner" },
          ]);
        }),
      ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
    }),
);

it.effect("retries formal-result persistence without repeating successful agents", () =>
  Effect.gen(function* () {
    const db = database();
    const agents = scriptedAgents((input) =>
      Effect.succeed(
        input.origin.step === "plan"
          ? { message: "Research", needsInput: false, steps: [plannedStep("research")] }
          : `${input.origin.step} final output`,
      ),
    );
    yield* withGoals(
      db,
      agents.service,
      Effect.gen(function* () {
        const goals = yield* WorkbenchGoals;
        db.exec(
          "CREATE TRIGGER fail_result BEFORE INSERT ON workbench_goal_results BEGIN SELECT RAISE(FAIL, 'disk full'); END",
        );
        const { taskId } = yield* goals.submit("project-1", "admin", {
          goal: "Formal report",
          requestId: "save",
        });
        yield* goals.awaitIdle(taskId);
        expect(yield* goals.get("project-1", taskId)).toMatchObject({
          status: "failed",
          result: null,
        });
        db.exec("DROP TRIGGER fail_result");
        yield* goals.message("project-1", taskId, "admin", {
          text: "Storage restored; retry",
          requestId: "save-again",
        });
        yield* goals.awaitIdle(taskId);
        expect(yield* goals.get("project-1", taskId)).toMatchObject({
          status: "completed",
          result: { text: "synthesis final output" },
        });
        expect(agents.calls.filter((item) => item.origin.step === "synthesis")).toHaveLength(1);
        expect(agents.calls.filter((item) => item.origin.step === "research")).toHaveLength(1);
      }),
    ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
  }),
);

it.effect.each([
  ["root assignment", [{ ...plannedStep("research"), nodeId: "root" }]],
  ["missing leaf", [{ ...plannedStep("research"), nodeId: "unknown" }]],
  ["dependency cycle", [plannedStep("research", ["draft"]), plannedStep("draft", ["research"])]],
  ["unknown dependency", [plannedStep("research", ["missing"])]],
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
        expect(yield* goals.get("project-1", taskId)).toMatchObject({
          status: "failed",
          result: null,
        });
        expect(agents.calls.map((item) => item.origin.step)).toEqual(["plan"]);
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
        const agents = Layer.succeed(
          WorkflowAgents,
          WorkflowAgents.of({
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
                      : "Verified research facts.";
                return {
                  ending: "completed" as const,
                  detail: "",
                  reply: typeof output === "string" ? output : "Plan",
                  output,
                };
              }),
            interrupt: () => Effect.succeed("ended" as const),
          }),
        );
        yield* Effect.gen(function* () {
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
          expect(calls.map((call) => call.origin.step)).toEqual(["plan", "research", "synthesis"]);
          expect(calls[2]?.thread).toBe("thread-plan");
          expect(calls[2]?.prompt).toContain("Verified research facts.");
          expect(
            calls.every((call) => call.project === "t3-project-1" || call.thread !== undefined),
          ).toBe(true);
        }).pipe(
          Effect.provide(
            layer.pipe(
              Layer.provide(
                Layer.succeed(GoalProject, {
                  resolve: () => Effect.succeed(ProjectId.make("t3-project-1")),
                }),
              ),
              Layer.provide(Layer.succeed(GoalDatabase, { database: db })),
              Layer.provide(agents),
              Layer.provide(providers),
              Layer.provide(NodeServices.layer),
            ),
          ),
        );
      }),
    ),
);
