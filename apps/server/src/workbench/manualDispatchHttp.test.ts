import * as NodeSqlite from "node:sqlite";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  ProjectId,
  ServerProvider,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as HttpRouter from "effect/http/HttpRouter";
import { createWorkflowService } from "../../../../packages/workbench-core/src/workflow/service.ts";
import { openSqliteWorkflowStore } from "../../../../packages/workbench-adapters/src/sqlite/workflowStore.ts";
import * as SqliteProjects from "../../../../packages/workbench-adapters/src/sqlite/SqliteProjects.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import WorkflowsMigration from "../persistence/Migrations/110_Workflows.ts";
import WorkflowSkippedRunsMigration from "../persistence/Migrations/113_WorkflowSkippedRuns.ts";
import WorkflowRunTagsMigration from "../persistence/Migrations/115_WorkflowRunTags.ts";
import WorkflowMailSenderMigration from "../persistence/Migrations/117_WorkflowMailSender.ts";
import WorkflowPoolsMigration from "../persistence/Migrations/118_WorkflowPools.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { layerKeyValues } from "../workflows/stepServices.ts";
import * as WorkflowAgents from "../workflows/WorkflowAgents.ts";
import * as WorkflowEngine from "../workflows/WorkflowEngine.ts";
import { unavailable, WorkflowForge } from "../workflows/WorkflowForge.ts";
import * as Workflows from "../workflows/Workflows.ts";
import { workbenchExecutor } from "../workflows/workbenchExecutor.ts";
import * as ManualDispatch from "./ManualDispatch.ts";
import { GoalProject } from "./goalProjectLocation.ts";
import * as T3AgentDeltaFile from "./t3AgentDeltaFile.ts";
import * as WorkbenchDispatch from "./WorkbenchDispatch.ts";
import * as WorkbenchDispatchStore from "./WorkbenchDispatchStore.ts";
import * as WorkbenchWorkflows from "./WorkbenchWorkflows.ts";
import * as WorkbenchFiles from "./files/WorkbenchFiles.ts";
import { layerTasks } from "./files/bootstrap.ts";
import * as WorkflowHttp from "./workflowHttp.ts";

const authLayer = EnvironmentAuth.layer.pipe(
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ServerEnvironment.layerIdentity),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "manual-dispatch-auth-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const provider = Schema.decodeSync(ServerProvider)({
  instanceId: "fixture-agent",
  driver: "codex",
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  availability: "available",
  auth: { status: "authenticated" },
  checkedAt: "2026-11-29T00:00:00.000Z",
  models: [
    {
      slug: "fixture-model",
      name: "Fixture",
      isCustom: false,
      isDefault: true,
      capabilities: null,
    },
  ],
});

const organization = (name = "Reviewer", instanceId = "fixture-agent") => ({
  team: { name: "Hiring", description: "" },
  organization: {
    rootNodeId: "root",
    nodes: [
      {
        id: "root",
        name,
        responsibility: "Review candidate evidence",
        prompt: "Use the submitted position",
        parentIds: [],
        assignee: { kind: "agent", instanceId },
        tools: [] as string[],
        tokenLimit: null as number | null,
        models: ["fixture-model"],
        reviewRules: [],
      },
    ],
  },
});

const receipt = Schema.decodeUnknownSync(
  Schema.Struct({ taskId: Schema.String, runId: Schema.String }),
);
const input = { position: "Product manager" };

const harness = Effect.fnUntraced(function* (
  options: { constrained?: boolean; noTools?: boolean } = {},
) {
  const filesystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const folder = yield* filesystem.makeTempDirectoryScoped({ prefix: "manual-dispatch-http-" });
  const filename = path.join(folder, "statev2.sqlite");
  let db = new NodeSqlite.DatabaseSync(filename);
  yield* Effect.addFinalizer(() => Effect.sync(() => db.close()));
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE workbench_teams(id TEXT PRIMARY KEY,request_id TEXT NOT NULL UNIQUE,name TEXT NOT NULL,description TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,created_by TEXT NOT NULL,updated_by TEXT NOT NULL) WITHOUT ROWID;
    CREATE TABLE workbench_projects(id TEXT PRIMARY KEY,request_id TEXT NOT NULL UNIQUE,team_id TEXT REFERENCES workbench_teams(id),name TEXT NOT NULL,work_directory TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,created_by TEXT NOT NULL,updated_by TEXT NOT NULL) WITHOUT ROWID;
    CREATE TABLE workbench_organization_revisions(team_id TEXT,revision INTEGER,snapshot TEXT,saved_by TEXT);
    INSERT INTO workbench_teams VALUES('team','team-request','Hiring','','now','now','admin','admin');
    INSERT INTO workbench_projects VALUES('project','project-request','team','Hiring',NULL,'now','now','admin','admin'),('other','other-request','team','Other',NULL,'now','now','admin','admin');`);
  db.prepare("UPDATE workbench_projects SET work_directory=?").run(folder);
  const reviseOrganization = (revision: number, snapshot = organization()) =>
    db
      .prepare("INSERT INTO workbench_organization_revisions VALUES('team',?,?,'admin')")
      .run(revision, JSON.stringify(snapshot));
  const originalOrganization = organization();
  if (options.constrained) {
    originalOrganization.organization.nodes[0]!.tools = ["read"];
    originalOrganization.organization.nodes[0]!.tokenLimit = 8000;
  }
  reviseOrganization(7, originalOrganization);
  const workflowStore = openSqliteWorkflowStore(db, "project");
  const author = createWorkflowService({
    store: workflowStore,
    currentTeamGraph: async () => workflowStore.context().teamGraph,
    newId: () => "workflow",
    actor: () => "author",
    now: () => "2026-11-29T00:00:00.000Z",
  });
  const draft = yield* Effect.promise(() =>
    author.createDraft({
      name: "Candidate review",
      description: "Review submitted candidate evidence",
    }),
  );
  const confirmedDraft = {
    ...draft,
    deliverable: "Candidate report",
    memberIds: ["root"],
    inputFields: [
      {
        key: "position",
        label: "Position",
        kind: "shortText" as const,
        required: true,
        description: "",
      },
    ],
    steps: [
      {
        id: "review",
        title: "Review candidate",
        ownerId: "root",
        mode: "execution" as const,
        dependsOn: [],
        position: { x: 0, y: 0 },
        config: {
          prompt: "Pinned review instructions",
          inputRefs: [{ kind: "dispatch" as const, fieldKey: "position" }],
          outputKey: "report",
          outputLabel: "Report",
          tools: options.constrained ? "read" : options.noTools ? "无工具" : "",
          tokens: options.constrained ? 4000 : Number.MAX_SAFE_INTEGER,
          model: "fixture-model",
        },
      },
    ],
  };
  const confirmed = yield* Effect.promise(() =>
    author.confirmDraft(draft.id, draft.revision, confirmedDraft),
  );
  expect(confirmed, JSON.stringify(confirmed)).toMatchObject({
    ok: true,
    value: { versionNumber: 1 },
  });
  const sqlLayer = NodeSqliteClient.layer({ filename });
  const keyValuesLayer = layerKeyValues.pipe(Layer.provideMerge(sqlLayer));
  yield* Effect.provide(
    WorkflowsMigration.pipe(
      Effect.andThen(WorkflowSkippedRunsMigration),
      Effect.andThen(WorkflowRunTagsMigration),
      Effect.andThen(WorkflowMailSenderMigration),
      Effect.andThen(WorkflowPoolsMigration),
    ),
    sqlLayer,
  );
  const session = yield* auth.issueSession({
    subject: "actual-admin",
    scopes: [AuthSettingsWriteScope, AuthOrchestrationOperateScope],
  });
  const anotherSession = yield* auth.issueSession({
    subject: "actual-admin",
    scopes: [AuthSettingsWriteScope, AuthOrchestrationOperateScope],
  });
  const reader = yield* auth.issueSession({
    subject: "reader",
    scopes: [AuthOrchestrationReadScope],
  });
  const otherActor = yield* auth.issueSession({
    subject: "other-admin",
    scopes: [AuthSettingsWriteScope, AuthOrchestrationOperateScope],
  });
  const settingsOnly = yield* auth.issueSession({
    subject: "settings-only-admin",
    scopes: [AuthSettingsWriteScope],
  });
  const base = "/api/workbench/projects/project/workflows/workflow/versions/1/dispatch";
  const boot = Effect.fnUntraced(function* (
    options: {
      enabled?: boolean;
      providers?: readonly ServerProvider[];
      blocked?: boolean;
      modelEnabled?: boolean;
    } = {},
  ) {
    if (options.modelEnabled !== undefined) {
      yield* filesystem.writeFileString(
        path.join(folder, "workbench-agent-deltas.json"),
        JSON.stringify({
          models: { "fixture-agent": { "fixture-model": { enabled: options.modelEnabled } } },
          customModels: {},
          lastCheck: {},
        }),
      );
    }
    const persistence = Layer.succeedContext(yield* Layer.build(keyValuesLayer));
    const storeContext = yield* Layer.build(
      WorkbenchDispatchStore.layer.pipe(
        Layer.provide(persistence),
        Layer.provide(SecureRandom.layerWebCrypto),
      ),
    );
    const store = Context.get(storeContext, WorkbenchDispatchStore.WorkbenchDispatchStore);
    const storeLayer = Layer.succeedContext(storeContext);
    const filesLayer = WorkbenchFiles.layerAt({ storageRoot: path.join(folder, "files") }).pipe(
      Layer.provide(layerTasks),
      Layer.provide(storeLayer),
      Layer.provide(SqliteProjects.layer.pipe(Layer.provide(persistence))),
    );
    const started = yield* Deferred.make<void>();
    const prompts = new Map<string, string>();
    const runtimeProjects = new Map<string, string | undefined>();
    const projectResolutions: Array<{
      projectId: string;
      directory: string | null;
      title: string;
    }> = [];
    const agents = WorkflowAgents.WorkflowAgents.of({
      start: (request) =>
        Effect.sync(() => {
          prompts.set(request.key, request.prompt);
          runtimeProjects.set(request.key, request.project);
          return { threadId: `thread/${request.key}`, turnId: request.key };
        }).pipe(Effect.tap(() => Deferred.succeed(started, undefined))),
      result: (turn) =>
        options.blocked
          ? Effect.never
          : Effect.succeed({
              ending: "completed" as const,
              detail: "",
              reply: prompts.get(turn.turnId) ?? "Recovered candidate report",
              output: "Candidate report",
            }),
      interrupt: () => Effect.succeed("ended" as const),
    });
    const engine = WorkflowEngine.layer([workbenchExecutor]).pipe(
      Layer.provide(Layer.succeed(WorkflowAgents.WorkflowAgents, agents)),
      Layer.provide(Layer.succeed(WorkflowForge, unavailable)),
      Layer.provide(persistence),
      Layer.provide(NodeCrypto.layer),
    );
    const dispatchLayer = WorkbenchDispatch.layer.pipe(
      Layer.provide(storeLayer),
      Layer.provideMerge(filesLayer),
      Layer.provide(
        Layer.succeed(WorkbenchDispatch.WorkbenchCapabilities, {
          enforces: () => false,
          instanceAvailable: (instanceId) =>
            (options.providers ?? [provider]).some(
              (candidate) => candidate.instanceId === instanceId && candidate.enabled,
            ),
        }),
      ),
      Layer.provideMerge(engine),
    );
    const runtime = Layer.mergeAll(
      dispatchLayer,
      storeLayer,
      persistence,
      SecureRandom.layerWebCrypto,
      Layer.succeed(WorkbenchWorkflows.WorkflowDatabase, { db }),
      Layer.succeed(GoalProject, {
        resolve: (projectId, directory, title) =>
          Effect.sync(() => {
            projectResolutions.push({ projectId, directory, title });
            return ProjectId.make("native-project");
          }),
      }),
      ServerSettings.layerTest({ workflowsEnabled: options.enabled ?? true }),
      options.modelEnabled === undefined ? Layer.empty : T3AgentDeltaFile.layer(folder),
      Layer.mock(ProviderRegistry.ProviderRegistry)({
        getProviders: Effect.succeed(options.providers ?? [provider]),
      }),
    );
    const context = yield* Layer.build(
      Layer.mergeAll(ManualDispatch.layer, WorkbenchWorkflows.layer).pipe(
        Layer.provideMerge(runtime),
      ),
    );
    const { handler, dispose } = HttpRouter.toWebHandler(
      WorkflowHttp.layer.pipe(
        Layer.provide(Layer.succeedContext(context)),
        Layer.provide(Layer.succeed(EnvironmentAuth.EnvironmentAuth, auth)),
        Layer.provide(NodeCrypto.layer),
      ),
      { disableLogger: true },
    );
    yield* Effect.addFinalizer(() => Effect.promise(dispose));
    const request = (body: unknown, token: string | null = session.token, endpoint = base) =>
      Effect.promise(() =>
        handler(
          new Request(`http://localhost${endpoint}`, {
            method: "POST",
            headers: {
              ...(token ? { authorization: `Bearer ${token}` } : {}),
              "content-type": "application/json",
            },
            body: JSON.stringify(body),
          }),
          Context.empty(),
        ),
      );
    const submit = Effect.fnUntraced(function* (
      requestId: string,
      values = input,
      token = session.token,
    ) {
      const response = yield* request({ requestId, input: values }, token);
      const body: unknown = yield* Effect.promise(() => response.json());
      expect(response.status, JSON.stringify(body)).toBe(200);
      return receipt(body);
    });
    return {
      request,
      submit,
      store,
      started,
      prompts,
      runtimeProjects,
      projectResolutions,
      files: Context.get(context, WorkbenchFiles.WorkbenchFiles),
      dispatch: Context.get(context, WorkbenchDispatch.WorkbenchDispatch),
      workflows: Context.get(context, Workflows.Workflows),
      manual: Context.get(context, ManualDispatch.ManualDispatch),
    };
  });
  return {
    boot,
    base,
    author,
    confirmedDraft,
    session,
    anotherSession,
    reader,
    otherActor,
    settingsOnly,
    reviseOrganization,
    workDirectory: folder,
    setWorkDirectory: (directory: string | null) =>
      db
        .prepare("UPDATE workbench_projects SET work_directory=? WHERE id='project'")
        .run(directory),
    reopen: () => {
      db.close();
      db = new NodeSqlite.DatabaseSync(filename);
      db.exec("PRAGMA foreign_keys=ON");
    },
  };
});

const live = <Value, Error>(
  test: Effect.Effect<
    Value,
    Error,
    EnvironmentAuth.EnvironmentAuth | FileSystem.FileSystem | Path.Path | Scope.Scope
  >,
) => Effect.scoped(test).pipe(Effect.provide(authLayer));

it.live(
  "dispatches a stored confirmed version through HTTP into the real engine and task store",
  () =>
    live(
      Effect.gen(function* () {
        const fixture = yield* harness();
        const edited = yield* Effect.promise(() => fixture.author.startRevision("workflow", 1));
        expect(
          yield* Effect.promise(() =>
            fixture.author.saveDraft({
              ...edited,
              name: "Unconfirmed replacement",
              steps: edited.steps.map((step) => ({
                ...step,
                config: { ...step.config, prompt: "Never run unconfirmed instructions" },
              })),
            }),
          ),
        ).toMatchObject({ ok: true });
        const server = yield* fixture.boot();
        const result = yield* server.submit("stored-version");
        const task = yield* server.store.get(result.taskId);
        expect(task).toMatchObject({
          projectId: "project",
          teamId: "team",
          workflowVersionId: "workflow/v1",
          submittedBy: "actual-admin",
          input,
          runId: result.runId,
        });
        expect(task.snapshot.steps[0]).toMatchObject({
          agentInstanceId: "fixture-agent",
          model: "fixture-model",
          brief: "Pinned review instructions\n{position}",
        });
        const ended = yield* server.workflows.waitFor(
          result.runId,
          (run) => run.status !== "running" && run.status !== "waiting",
        );
        expect(ended.status).toBe("completed");
        yield* server.dispatch.recover();
        expect((yield* server.store.get(result.taskId)).status).toBe("completed");
        expect(yield* server.store.result(result.taskId)).toMatchObject({ taskId: result.taskId });
        expect([...server.prompts.values()].join("\n")).toContain("Pinned review instructions");
        expect([...server.prompts.values()].join("\n")).not.toContain(
          "Never run unconfirmed instructions",
        );
      }),
    ),
);

it.live(
  "pins the resolved native project instead of passing the business project ID to the agent",
  () =>
    live(
      Effect.gen(function* () {
        const fixture = yield* harness();
        const server = yield* fixture.boot({ blocked: true });
        const result = yield* server.submit("native-project-identity");
        yield* Deferred.await(server.started);
        expect(server.projectResolutions).toEqual([
          {
            projectId: "project",
            directory: fixture.workDirectory,
            title: "Hiring",
          },
        ]);
        expect(yield* server.store.get(result.taskId)).toMatchObject({
          projectId: "project",
          snapshot: { projectId: "project", runtimeProjectId: "native-project" },
        });
        expect([...server.runtimeProjects.values()]).toEqual(["native-project"]);
      }),
    ),
);

it.live(
  "requires authenticated settings-write and orchestration-operate grants before registration",
  () =>
    live(
      Effect.gen(function* () {
        const fixture = yield* harness();
        const server = yield* fixture.boot();
        const body = { requestId: "scope-check", input };
        expect((yield* server.request(body, null)).status).toBe(401);
        expect((yield* server.request(body, fixture.reader.token)).status).toBe(403);
        expect((yield* server.request(body, fixture.settingsOnly.token)).status).toBe(403);
        expect(yield* server.store.intents).toEqual([]);
        expect(yield* server.workflows.list()).toEqual([]);
      }),
    ),
);

it.live(
  "rejects client snapshots, forged identity, excess fields and malformed dispatch bodies",
  () =>
    live(
      Effect.gen(function* () {
        const fixture = yield* harness();
        const server = yield* fixture.boot();
        const invalidBodies = [
          { requestId: "strict", input, snapshot: { workflowVersionId: "forged" } },
          { requestId: "strict", input, form: [] },
          { requestId: "strict", input, actor: "forged-admin" },
          { requestId: "strict", input, projectId: "other" },
          { requestId: "strict", input, workflowId: "other" },
          { requestId: "strict", input, version: 99 },
          { requestId: "", input },
          { requestId: "   ", input },
          { requestId: "too-long".repeat(30), input },
          { requestId: "strict", input: { position: 42 } },
          { requestId: "strict", input, materialIds: [null] },
          { requestId: "strict", input, materialIds: "untrusted-path" },
          { input },
          null,
        ];
        for (const body of invalidBodies) {
          const response = yield* server.request(body);
          expect(response.status, JSON.stringify(body)).toBe(400);
        }
        expect(
          (yield* server.request(
            { requestId: "strict-query", input },
            fixture.session.token,
            `${fixture.base}?snapshot=forged`,
          )).status,
        ).toBe(400);
        expect(yield* server.store.intents).toEqual([]);
        expect(yield* server.workflows.list()).toEqual([]);
      }),
    ),
);

it.live("keeps confirmed workflow ownership and version lookup scoped to the route project", () =>
  live(
    Effect.gen(function* () {
      const fixture = yield* harness();
      const server = yield* fixture.boot();
      for (const endpoint of [
        fixture.base.replace("/projects/project/", "/projects/other/"),
        fixture.base.replace("/workflows/workflow/", "/workflows/missing/"),
        fixture.base.replace("/versions/1/", "/versions/2/"),
      ]) {
        expect(
          (yield* server.request(
            { requestId: "scoped-version", input },
            fixture.session.token,
            endpoint,
          )).status,
        ).toBe(404);
      }
      expect(yield* server.store.intents).toEqual([]);
      expect(yield* server.workflows.list()).toEqual([]);
    }),
  ),
);

it.live("retries across sessions of the same subject reuse exactly one durable task and run", () =>
  live(
    Effect.gen(function* () {
      const fixture = yield* harness();
      expect(fixture.session.sessionId).not.toBe(fixture.anotherSession.sessionId);
      const server = yield* fixture.boot({ blocked: true });
      const [first, duplicate] = yield* Effect.all(
        [
          server.submit("same-submission"),
          server.submit("same-submission", input, fixture.anotherSession.token),
        ],
        { concurrency: "unbounded" },
      );
      expect(duplicate).toEqual(first);
      expect((yield* server.store.get(first.taskId)).submittedBy).toBe("actual-admin");
      expect((yield* server.workflows.list()).map((run) => run.runId)).toEqual([first.runId]);
      expect(yield* server.store.intents).toEqual([]);
    }),
  ),
);

it.live("conflicts on changed input under the same key without altering the original task", () =>
  live(
    Effect.gen(function* () {
      const fixture = yield* harness();
      const server = yield* fixture.boot({ blocked: true });
      const first = yield* server.submit("input-fingerprint");
      const response = yield* server.request(
        { requestId: "input-fingerprint", input: { position: "Engineer" } },
        fixture.anotherSession.token,
      );
      expect(response.status).toBe(409);
      expect(yield* Effect.promise(() => response.json())).toMatchObject({
        error: { taskId: first.taskId },
      });
      expect((yield* server.store.get(first.taskId)).input).toEqual(input);
      expect(yield* server.submit("input-fingerprint")).toEqual(first);
      expect(yield* server.workflows.list()).toHaveLength(1);
    }),
  ),
);

it.live("uses a new requestId for a new task but never conflates different administrators", () =>
  live(
    Effect.gen(function* () {
      const fixture = yield* harness();
      const server = yield* fixture.boot({ blocked: true });
      const first = yield* server.submit("original");
      const redispatched = yield* server.submit("redispatch");
      const otherOwner = yield* server.submit("original", input, fixture.otherActor.token);
      expect(new Set([first.taskId, redispatched.taskId, otherOwner.taskId]).size).toBe(3);
      expect(new Set([first.runId, redispatched.runId, otherOwner.runId]).size).toBe(3);
      expect((yield* server.store.get(otherOwner.taskId)).submittedBy).toBe("other-admin");
      expect(yield* server.workflows.list()).toHaveLength(3);
    }),
  ),
);

it.live(
  "uses the compatible current organization revision without changing confirmed instructions",
  () =>
    live(
      Effect.gen(function* () {
        const fixture = yield* harness();
        fixture.reviseOrganization(8, organization("Renamed reviewer"));
        const server = yield* fixture.boot({ blocked: true });
        const result = yield* server.submit("current-organization");
        const task = yield* server.store.get(result.taskId);
        expect(task.snapshot).toMatchObject({
          organizationRevision: 8,
          workflowVersionId: "workflow/v1",
        });
        expect(task.snapshot.steps[0]?.brief).toBe("Pinned review instructions\n{position}");
      }),
    ),
);

it.live("refuses an incompatible current organization before creating a task or run", () =>
  live(
    Effect.gen(function* () {
      const fixture = yield* harness();
      const stricter = organization();
      stricter.organization.nodes[0]!.tokenLimit = 2000;
      fixture.reviseOrganization(8, stricter);
      const server = yield* fixture.boot();
      const response = yield* server.request({ requestId: "incompatible-org", input });
      expect(response.status).toBe(422);
      expect(yield* server.store.intents).toEqual([]);
      expect(yield* server.workflows.list()).toEqual([]);
    }),
  ),
);

it.live.each([
  ["missing instance", []],
  ["disabled instance", [{ ...provider, enabled: false }]],
  ["unavailable instance", [{ ...provider, availability: "unavailable" as const }]],
  ["uninstalled instance", [{ ...provider, installed: false }]],
  ["missing model", [{ ...provider, models: [] }]],
  [
    "non-default model without an enabled preference",
    [
      {
        ...provider,
        models: provider.models.map((model) => ({ ...model, isDefault: false })),
      },
    ],
  ],
] as const)("refuses %s before any task registration", ([_label, providers]) =>
  live(
    Effect.gen(function* () {
      const fixture = yield* harness();
      const server = yield* fixture.boot({ providers });
      const response = yield* server.request({ requestId: "availability", input });
      const body: unknown = yield* Effect.promise(() => response.json());
      expect(response.status, JSON.stringify(body)).toBe(422);
      expect(body).toMatchObject({
        error: { stepId: "review" },
      });
      expect(yield* server.store.intents).toEqual([]);
      expect(yield* server.workflows.list()).toEqual([]);
    }),
  ),
);

it.live("rejects a catalog model disabled in persisted provider preferences", () =>
  live(
    Effect.gen(function* () {
      const fixture = yield* harness();
      const server = yield* fixture.boot({ modelEnabled: false });
      const response = yield* server.request({ requestId: "disabled-model", input });
      expect(response.status).toBe(422);
      expect(yield* Effect.promise(() => response.json())).toMatchObject({
        error: { stepId: "review", message: expect.stringMatching(/model|enable/i) },
      });
      expect(yield* server.store.intents).toEqual([]);
      expect(yield* server.workflows.list()).toEqual([]);
    }),
  ),
);

it.live("allows an explicitly enabled catalog model that is not a provider default", () =>
  live(
    Effect.gen(function* () {
      const fixture = yield* harness();
      const server = yield* fixture.boot({
        blocked: true,
        modelEnabled: true,
        providers: [
          {
            ...provider,
            models: provider.models.map((model) => ({ ...model, isDefault: false })),
          },
        ],
      });
      const result = yield* server.submit("enabled-catalog-model");
      expect((yield* server.store.get(result.taskId)).runId).toBe(result.runId);
    }),
  ),
);

it.live.each([null, "/missing/manual-dispatch-http-work-directory"])(
  "rejects an unavailable work directory (%s) before registration",
  (directory) =>
    live(
      Effect.gen(function* () {
        const fixture = yield* harness();
        fixture.setWorkDirectory(directory);
        const server = yield* fixture.boot();
        const response = yield* server.request({ requestId: "missing-directory", input });
        expect(response.status).toBe(422);
        expect(yield* Effect.promise(() => response.json())).toMatchObject({
          error: { message: expect.stringMatching(/work directory/i) },
        });
        expect(yield* server.store.intents).toEqual([]);
        expect(yield* server.workflows.list()).toEqual([]);
      }),
    ),
);

it.live("returns 503 when workflows are disabled and does not register a launch intent", () =>
  live(
    Effect.gen(function* () {
      const fixture = yield* harness();
      const server = yield* fixture.boot({ enabled: false });
      const response = yield* server.request({ requestId: "disabled", input });
      expect(response.status).toBe(503);
      expect(yield* Effect.promise(() => response.json())).toMatchObject({
        error: { code: "workflows.disabled" },
      });
      expect(yield* server.store.intents).toEqual([]);
      expect(yield* server.workflows.list()).toEqual([]);
    }),
  ),
);

it.live("blocks confirmed hard limits the real host cannot enforce before task registration", () =>
  live(
    Effect.gen(function* () {
      const fixture = yield* harness({ constrained: true });
      const server = yield* fixture.boot();
      const response = yield* server.request({ requestId: "unenforceable-limits", input });
      expect(response.status).toBe(422);
      expect(yield* Effect.promise(() => response.json())).toMatchObject({
        error: {
          stepId: "review",
          message: expect.stringMatching(/enforce|token|tool/i),
        },
      });
      expect(yield* server.store.intents).toEqual([]);
      expect(yield* server.workflows.list()).toEqual([]);
    }),
  ),
);

it.live("treats 无工具 as a real no-tools restriction rather than an unconstrained workflow", () =>
  live(
    Effect.gen(function* () {
      const fixture = yield* harness({ noTools: true });
      const server = yield* fixture.boot();
      const response = yield* server.request({ requestId: "no-tools-restriction", input });
      expect(response.status).toBe(422);
      expect(yield* Effect.promise(() => response.json())).toMatchObject({
        error: { stepId: "review", message: expect.stringMatching(/tool.*enforce/i) },
      });
      expect(yield* server.store.intents).toEqual([]);
      expect(yield* server.workflows.list()).toEqual([]);
    }),
  ),
);

it.live("accepts a ready legacy provider snapshot with no optional availability field", () =>
  live(
    Effect.gen(function* () {
      const fixture = yield* harness();
      const server = yield* fixture.boot({
        blocked: true,
        providers: [{ ...provider, availability: undefined }],
      });
      const result = yield* server.submit("legacy-availability");
      expect((yield* server.store.get(result.taskId)).runId).toBe(result.runId);
    }),
  ),
);

it.live("validates stored form inputs without burning the retry key", () =>
  live(
    Effect.gen(function* () {
      const fixture = yield* harness();
      const server = yield* fixture.boot({ blocked: true });
      for (const values of [{}, { position: " " }, { ...input, unconfirmedField: "untrusted" }]) {
        expect((yield* server.request({ requestId: "fix-input", input: values })).status).toBe(422);
      }
      expect(yield* server.workflows.list()).toEqual([]);
      expect(yield* server.store.intents).toEqual([]);
      yield* server.submit("fix-input");
      expect(yield* server.workflows.list()).toHaveLength(1);
    }),
  ),
);

it.live("checks real attachment project and subject ownership before recording dispatch", () =>
  live(
    Effect.gen(function* () {
      const fixture = yield* harness();
      const server = yield* fixture.boot({ blocked: true });
      const stage = (projectId: string, userId: string) =>
        server.files.stage({
          scope: { kind: "project", projectId },
          actor: { kind: "workbench-admin", userId },
          file: {
            name: "resume.txt",
            mimeType: "text/plain",
            bytes: new TextEncoder().encode("candidate evidence"),
          },
        });
      const foreignProject = yield* stage("other", "actual-admin");
      const foreignOwner = yield* stage("project", "other-admin");
      const own = yield* stage("project", "actual-admin");
      for (const materialId of [
        foreignProject.materialId,
        foreignOwner.materialId,
        "missing-material",
      ]) {
        const response = yield* server.request({
          requestId: "attachment-scope",
          input,
          materialIds: [materialId],
        });
        expect(response.status).toBe(422);
        expect(yield* Effect.promise(() => response.json())).toMatchObject({
          error: { message: expect.stringMatching(/material|project|administrator/i) },
        });
      }
      expect(yield* server.store.intents).toEqual([]);
      expect(yield* server.workflows.list()).toEqual([]);
      const response = yield* server.request(
        { requestId: "attachment-scope", input, materialIds: [own.materialId] },
        fixture.anotherSession.token,
      );
      expect(response.status).toBe(200);
      const result = receipt(yield* Effect.promise(() => response.json()));
      expect(yield* server.store.get(result.taskId)).toMatchObject({
        submittedBy: "actual-admin",
        materialIds: [own.materialId],
      });
      const changed = yield* server.request({
        requestId: "attachment-scope",
        input,
        materialIds: [],
      });
      expect(changed.status).toBe(409);
    }),
  ),
);

it.live(
  "recovers a persisted HTTP task and run after closing and rebuilding the SQLite runtime",
  () =>
    live(
      Effect.gen(function* () {
        const fixture = yield* harness();
        const first = yield* Effect.scoped(
          Effect.gen(function* () {
            const server = yield* fixture.boot({ blocked: true });
            const result = yield* server.submit("restart-durable");
            yield* Deferred.await(server.started);
            expect((yield* server.store.get(result.taskId)).status).toBe("launched");
            return result;
          }),
        );
        fixture.reopen();
        yield* Effect.scoped(
          Effect.gen(function* () {
            const server = yield* fixture.boot();
            expect(
              yield* server.submit("restart-durable", input, fixture.anotherSession.token),
            ).toEqual(first);
            const ended = yield* server.workflows.waitFor(
              first.runId,
              (run) => run.status !== "running" && run.status !== "waiting",
            );
            expect(ended.status).toBe("completed");
            yield* server.dispatch.recover();
            expect(yield* server.store.get(first.taskId)).toMatchObject({
              status: "completed",
              runId: first.runId,
              input,
              snapshot: { projectId: "project", runtimeProjectId: "native-project" },
            });
            expect(server.projectResolutions).toEqual([]);
            expect(yield* server.store.result(first.taskId)).toMatchObject({
              taskId: first.taskId,
            });
            expect(yield* server.workflows.list()).toHaveLength(1);
            expect(yield* server.store.intents).toEqual([]);
          }),
        );
      }),
    ),
);
