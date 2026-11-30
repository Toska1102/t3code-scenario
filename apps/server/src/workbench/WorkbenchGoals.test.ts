import * as NodeSqlite from "node:sqlite";
import { expect, it } from "@effect/vitest";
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

import { WorkflowAgentError, WorkflowAgents } from "../workflows/WorkflowAgents.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { WorkbenchGoals, layer } from "./WorkbenchGoals.ts";
import * as GoalExecution from "./WorkbenchGoalExecution.ts";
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
import { GOAL_EXECUTOR_NAME, ProjectId, WorkbenchGoalRunPayload } from "@t3tools/contracts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as T3AgentDeltaFile from "./t3AgentDeltaFile.ts";
import { GoalProject } from "./goalProjectLocation.ts";
import { followupKey, openGoalStore, GoalDatabase, type GoalState } from "./WorkbenchGoalStore.ts";
import * as Files from "./files/WorkbenchFiles.ts";
import * as WorkflowStore from "../workflows/WorkflowStore.ts";
import { layerTasks } from "./files/bootstrap.ts";
import { WorkbenchDispatchStore } from "./WorkbenchDispatchStore.ts";
import { WorkbenchTaskNotFound } from "./WorkbenchSchema.ts";
import { ProjectRepository } from "@t3tools/workbench-core";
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
                output: (typeof output === "string" && inputIsLeaf(inputs.get(turn.turnId)!)
                  ? { needsInput: false, text: output }
                  : output) as import("effect/Schema").Json,
              }),
        })),
      ),
    interrupt: () => Effect.succeed("ended" as const),
  });
  return { calls, service };
};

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
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root =
        typeof storageRoot === "string" ? storageRoot : yield* fs.makeTempDirectoryScoped();
      const fileLayer = Files.layerAt({ storageRoot: root }).pipe(
        Layer.provide(layerTasks),
        Layer.provide(WorkflowStore.layer),
        Layer.provide(Layer.succeed(GoalDatabase, { database: db })),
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
        Layer.provide(Layer.succeed(GoalDatabase, { database: db })),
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
            Effect.map(Workflows.Workflows, (service) => guardGoalStarts(service, execution)),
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
        expect(agents.calls.map((input) => input.origin.step)).toEqual(["plan"]);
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
          target === "root" ? [] : ["plan"],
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

it.effect("reviews the successful output attempt after a failed leaf retry", () =>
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
        input.origin.step === "plan"
          ? {
              message: "Draft report",
              needsInput: false,
              steps: [{ ...plannedStep("draft"), input: "Document the literal {customer_name}." }],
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
        fail = false;
        yield* goals.message("project-1", taskId, "admin", { text: "Retry", requestId: "retry" });
        yield* goals.awaitIdle(taskId);
        const reviews = createWorkbenchReviewService({
          store: createWorkbenchReviewSqliteStore(db),
        });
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
            { actorId: "deputy" },
          ),
        ).toThrow();
        reviews.decideReview(
          { ...entry!, decision: "approve", requestId: "approve-2" },
          { actorId: "deputy" },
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

it.effect.each(["starting", "plan", "leaves"] as const)(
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
          steps: [plannedStep("draft"), plannedStep("research")],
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
          if (stage === "leaves" && turn.threadId === "thread-plan")
            return agents.service.result(turn);
          return Effect.gen(function* () {
            const stopped = yield* Deferred.make<void>();
            blocked.set(turn.turnId, stopped);
            if (blocked.size === (stage === "plan" ? 1 : 2)) {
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
          if (input.origin.step === "research" && ++researchAttempts === 2 && failRework)
            return null;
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
          ]);
          const reviews = createWorkbenchReviewService({
            store: createWorkbenchReviewSqliteStore(db),
          });
          const entry = reviews.listOpenReviews({ reviewerId: "review-owner" })[0]!;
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
            { actorId: "deputy" },
          );
          yield* goals.wakePending;
          yield* goals.awaitIdle(taskId);
          if (failRework) {
            expect(yield* goals.get("project-1", taskId)).toMatchObject({ status: "failed" });
            yield* goals.message("project-1", taskId, "admin", {
              text: "Retry the correction",
              requestId: "retry-rework",
            });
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
          expect(rework).toHaveLength(failRework ? 3 : 2);
          for (const replacement of rework.slice(1)) {
            expect(replacement.prompt).toContain("replace the outdated figures");
            expect(replacement.prompt).toContain("research reviewed output");
            expect(replacement.thread).toBeUndefined();
          }
          expect(agents.calls.filter((item) => item.origin.step === "independent")).toHaveLength(1);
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
              reason: "replace the outdated figures",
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
          status: "pending_delivery",
          result: null,
        });
        db.exec("DROP TRIGGER fail_result");
        yield* goals.retryDelivery("project-1", taskId);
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
          expect(agents.calls.map((input) => input.origin.step)).toEqual(
            issue === "unassigned reviewer" ? [] : ["plan"],
          );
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
          expect(agents.calls.map((input) => input.origin.step).slice(-2)).toEqual([
            "plan",
            "research",
          ]);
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
          expect(agents.calls.map((input) => input.origin.step).slice(-3)).toEqual([
            "research",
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
        expect(agents.calls.map((item) => item.origin.step)).toEqual(["plan"]);
      }),
    ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
  }),
);

it.effect("plans with role responsibilities and sends the full handbook only to its executor", () =>
  Effect.gen(function* () {
    const db = database();
    const handbook = "research-only\n".repeat(10_000);
    db.prepare("UPDATE workbench_organization_revisions SET snapshot = ?").run(
      JSON.stringify({
        organization: {
          rootNodeId: "root",
          nodes: [
            { ...node("root", []), prompt: "unique root instructions" },
            { ...node("research", ["root"]), prompt: handbook },
          ],
        },
      }),
    );
    const agents = scriptedAgents((input) =>
      Effect.succeed(
        input.origin.step === "plan"
          ? { message: "Research", needsInput: false, steps: [plannedStep("research")] }
          : "Finished",
      ),
    );
    yield* withGoals(
      db,
      agents.service,
      Effect.gen(function* () {
        const goals = yield* WorkbenchGoals;
        const { taskId } = yield* goals.submit("project-1", "admin", {
          goal: "Research",
          requestId: "handbook",
        });
        yield* goals.awaitIdle(taskId);
        const planner = agents.calls.find((input) => input.origin.step === "plan")!.prompt;
        expect(planner).toContain("Work as research");
        expect(planner.match(/unique root instructions/g)).toHaveLength(1);
        expect(planner).not.toContain("research-only");
        expect(agents.calls.find((input) => input.origin.step === "research")?.prompt).toContain(
          handbook,
        );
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

it.effect("retries an invalid root clarification route without completing the waiting leaf", () =>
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
            answers: [{ stepId: ++routes === 1 ? "unknown" : "draft", input: "Budget 42" }],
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
        yield* goals.message("project-1", taskId, "admin", {
          text: "Please retry",
          requestId: "retry-answer",
        });
        yield* goals.awaitIdle(taskId);
        expect((yield* goals.get("project-1", taskId)).status).toBe("completed");
        expect(routes).toBe(2);
      }),
    ).pipe(Effect.ensuring(Effect.sync(() => db.close())));
  }),
);
