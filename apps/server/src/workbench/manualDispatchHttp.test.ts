import * as NodeSqlite from "node:sqlite";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
  MANUAL_ROOT_CONVERSATION_ORIGIN,
  AuthSettingsWriteScope,
  ProjectId,
  ServerProvider,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as Scope from "effect/Scope";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as HttpRouter from "effect/http/HttpRouter";
import { createWorkflowService } from "../../../../packages/workbench-core/src/workflow/service.ts";
import type { WorkflowDraft } from "../../../../packages/workbench-contracts/src/workflow/types.ts";
import type { NodeAssignee } from "../../../../packages/workbench-core/src/teams/organization/Organization.ts";
import { openProjectChatStore } from "../../../../packages/workbench-adapters/src/sqlite/projectChatStore.ts";
import { createWorkbenchReviewSqliteStore } from "../../../../packages/workbench-adapters/src/sqlite/workbenchReviewSqliteStore.ts";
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
import * as WorkflowStore from "../workflows/WorkflowStore.ts";
import { authorizeWorkbenchStart, makeWorkbenchExecutor } from "../workflows/workbenchExecutor.ts";
import * as ManualDispatch from "./ManualDispatch.ts";
import * as ManualRootConversation from "./ManualRootConversation.ts";
import * as ManualRootRoutes from "./manualRootRoutes.ts";
import { GoalDatabase, makeGoalDatabase } from "./WorkbenchGoalStore.ts";
import { GoalProject } from "./goalProjectLocation.ts";
import * as T3AgentDeltaFile from "./t3AgentDeltaFile.ts";
import * as WorkbenchDispatch from "./WorkbenchDispatch.ts";
import * as WorkbenchDispatchStore from "./WorkbenchDispatchStore.ts";
import * as WorkbenchWorkflows from "./WorkbenchWorkflows.ts";
import * as WorkbenchFiles from "./files/WorkbenchFiles.ts";
import { layerTasks } from "./files/bootstrap.ts";
import * as WorkflowHttp from "./workflowHttp.ts";
import * as WorkbenchRuntimeReviews from "./WorkbenchRuntimeReviews.ts";
import { WorkbenchGoals } from "./WorkbenchGoals.ts";
import * as ReviewRoutes from "./reviewRoutes.ts";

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
        type: "role" as const,
        responsibility: "Review candidate evidence",
        prompt: "Use the submitted position",
        parentIds: [] as string[],
        assignee: { kind: "agent", instanceId } as NodeAssignee,
        tools: null as string[] | null,
        tokenLimit: null as number | null,
        models: ["fixture-model"],
        reviewRules: [] as { taskType: string; reviewerNodeId: string; required: boolean }[],
      },
    ],
  },
});

const receipt = Schema.decodeUnknownSync(
  Schema.Struct({ taskId: Schema.String, runId: Schema.String }),
);
const input = { position: "Product manager" };

const harness = Effect.fnUntraced(function* (
  options: {
    constrained?: boolean;
    noTools?: boolean;
    reviewed?: boolean;
    policy?: { tools: string[] | null; tokenLimit: number | null };
    firstDispatch?: boolean;
  } = {},
) {
  const filesystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const config = yield* ServerConfig.ServerConfig;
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
  if (options.policy) Object.assign(originalOrganization.organization.nodes[0]!, options.policy);
  if (options.constrained) {
    originalOrganization.organization.nodes[0]!.tools = ["read"];
    originalOrganization.organization.nodes[0]!.tokenLimit = 8000;
  }
  if (options.reviewed) {
    originalOrganization.organization.nodes.push({
      ...structuredClone(originalOrganization.organization.nodes[0]!),
      id: "human-reviewer",
      name: "Assigned reviewer",
      parentIds: ["root"],
      assignee: { kind: "person", personId: "actual-admin" },
    });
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
  const confirmedDraft: WorkflowDraft = {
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
          producesDeliverable: true,
          tools: options.policy
            ? (options.policy.tools?.join(", ") ?? "")
            : options.constrained
              ? "read"
              : options.noTools
                ? "无工具"
                : "",
          tokens:
            options.policy?.tokenLimit ?? (options.constrained ? 4000 : Number.MAX_SAFE_INTEGER),
          model: "fixture-model",
        },
      },
    ],
  };
  if (options.reviewed) {
    const template = confirmedDraft.steps[0]!;
    confirmedDraft.memberIds.push("human-reviewer");
    confirmedDraft.steps = [
      {
        ...structuredClone(template),
        id: "draft",
        title: "Draft evidence",
        config: {
          ...structuredClone(template.config),
          prompt: "Draft evidence",
          outputKey: "draft",
          producesDeliverable: false,
        },
      },
      {
        ...structuredClone(template),
        id: "independent",
        title: "Independent evidence",
        config: {
          ...structuredClone(template.config),
          prompt: "Independent evidence",
          outputKey: "independent",
          producesDeliverable: false,
        },
      },
      {
        ...structuredClone(template),
        id: "final",
        title: "Final report",
        dependsOn: ["draft", "independent"],
        config: {
          ...structuredClone(template.config),
          prompt: "Finalize evidence",
          inputRefs: [
            { kind: "step", stepId: "draft" },
            { kind: "step", stepId: "independent" },
          ],
          outputKey: "final",
        },
      },
      {
        ...structuredClone(template),
        id: "human_review",
        title: "Approve final report",
        ownerId: "human-reviewer",
        mode: "humanReview",
        dependsOn: ["final"],
        config: {
          ...structuredClone(template.config),
          inputRefs: [{ kind: "step", stepId: "final" }],
          outputKey: "approved",
          producesDeliverable: false,
        },
      },
    ];
  }
  if (options.firstDispatch) {
    confirmedDraft.inputFields.push({
      key: "resume",
      label: "Resume",
      kind: "file",
      required: true,
      description: "Candidate evidence",
    });
    const saved = yield* Effect.promise(() => author.saveDraft(confirmedDraft));
    if (!saved.ok) throw new Error(JSON.stringify(saved.problems));
    Object.assign(confirmedDraft, saved.value);
  } else {
    const confirmed = yield* Effect.promise(() =>
      author.confirmDraft(draft.id, draft.revision, confirmedDraft),
    );
    expect(confirmed, JSON.stringify(confirmed)).toMatchObject({
      ok: true,
      value: { versionNumber: 1 },
    });
  }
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
    scopes: [AuthSettingsWriteScope, AuthOrchestrationOperateScope, AuthOrchestrationReadScope],
  });
  const anotherSession = yield* auth.issueSession({
    subject: "actual-admin",
    scopes: [AuthSettingsWriteScope, AuthOrchestrationOperateScope, AuthOrchestrationReadScope],
  });
  const reader = yield* auth.issueSession({
    subject: "reader",
    scopes: [AuthOrchestrationReadScope],
  });
  const otherActor = yield* auth.issueSession({
    subject: "other-admin",
    scopes: [AuthSettingsWriteScope, AuthOrchestrationOperateScope, AuthOrchestrationReadScope],
  });
  const fileAdmin = yield* auth.issueSession({
    subject: "actual-admin",
    scopes: [
      AuthSettingsWriteScope,
      AuthOrchestrationOperateScope,
      AuthOrchestrationReadScope,
      AuthFilesystemReadScope,
      AuthFilesystemWriteScope,
    ],
  });
  const otherFileAdmin = yield* auth.issueSession({
    subject: "other-admin",
    scopes: [
      AuthSettingsWriteScope,
      AuthOrchestrationOperateScope,
      AuthOrchestrationReadScope,
      AuthFilesystemReadScope,
      AuthFilesystemWriteScope,
    ],
  });
  const settingsOnly = yield* auth.issueSession({
    subject: "settings-only-admin",
    scopes: [AuthSettingsWriteScope],
  });
  const base = "/api/workbench/projects/project/workflows/workflow/versions/1/dispatch";
  const boot = Effect.fnUntraced(function* (
    options: {
      enabled?: boolean;
      retiredExecutor?: boolean;
      providers?: readonly ServerProvider[];
      blocked?: boolean;
      modelEnabled?: boolean;
      onResolve?: () => void;
      beforeResolve?: Effect.Effect<void>;
      beforeStart?: Effect.Effect<void>;
      output?: (key: string) => Schema.Json;
      rootConversation?: { blockResult?: boolean };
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
    const reviewContext = yield* Layer.build(
      WorkbenchRuntimeReviews.layer.pipe(
        Layer.provide(storeLayer),
        Layer.provide(Layer.succeed(ServerConfig.ServerConfig, { ...config, dbPath: filename })),
      ),
    );
    const bridge = Context.get(reviewContext, WorkbenchRuntimeReviews.WorkbenchRuntimeReviews);
    const filesLayer = WorkbenchFiles.layerAt({ storageRoot: path.join(folder, "files") }).pipe(
      Layer.provide(layerTasks),
      Layer.provide(WorkflowStore.layer.pipe(Layer.provide(persistence))),
      Layer.provide(storeLayer),
      Layer.provide(SqliteProjects.layer.pipe(Layer.provide(persistence))),
    );
    const started = yield* Deferred.make<void>();
    const prompts = new Map<string, string>();
    const rootStarts: Parameters<WorkflowAgents.WorkflowAgents["Service"]["start"]>[0][] = [];
    const rootResult = yield* Deferred.make<WorkflowAgents.AgentTurn>();
    const starts: Array<{ key: string; prompt: string }> = [];
    const runtimeProjects = new Map<string, string | undefined>();
    const projectResolutions: Array<{
      projectId: string;
      directory: string | null;
      title: string;
    }> = [];
    const agents = WorkflowAgents.WorkflowAgents.of({
      start: (request) =>
        Effect.sync(() => {
          if (request.origin.workflow === MANUAL_ROOT_CONVERSATION_ORIGIN) {
            rootStarts.push(request);
            return { threadId: request.thread ?? `thread/${request.key}`, turnId: request.key };
          }
          starts.push({ key: request.key, prompt: request.prompt });
          prompts.set(request.key, request.prompt);
          runtimeProjects.set(request.key, request.project);
          return { threadId: `thread/${request.key}`, turnId: request.key };
        }).pipe(Effect.tap(() => Deferred.succeed(started, undefined))),
      result: (turn) =>
        turn.turnId.startsWith("workbench-manual-root/")
          ? Deferred.succeed(rootResult, turn).pipe(
              Effect.andThen(
                options.rootConversation?.blockResult
                  ? Effect.never
                  : Effect.succeed({
                      ending: "completed" as const,
                      detail: "",
                      reply: `Root reply for ${turn.turnId}`,
                    }),
              ),
            )
          : options.blocked
            ? Effect.never
            : Effect.succeed({
                ending: "completed" as const,
                detail: "",
                reply: prompts.get(turn.turnId) ?? "Recovered candidate report",
                output: options.output?.(turn.turnId) ?? "Candidate report",
              }),
      interrupt: () => Effect.succeed("ended" as const),
    });
    const engine = WorkflowEngine.layer(
      options.retiredExecutor
        ? []
        : [makeWorkbenchExecutor(authorizeWorkbenchStart(store), bridge)],
    ).pipe(
      Layer.provide(Layer.succeed(WorkflowAgents.WorkflowAgents, agents)),
      Layer.provide(Layer.succeed(WorkflowForge, unavailable)),
      Layer.provide(persistence),
      Layer.provide(filesLayer),
      Layer.provide(NodeCrypto.layer),
    );
    const { beforeStart } = options;
    const workflowsLayer = beforeStart
      ? Layer.effect(
          Workflows.Workflows,
          Effect.map(Workflows.Workflows, (workflows) =>
            Workflows.Workflows.of({
              ...workflows,
              start: (...args) => Effect.andThen(beforeStart, workflows.start(...args)),
            }),
          ),
        ).pipe(Layer.provide(engine))
      : engine;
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
      Layer.provideMerge(workflowsLayer),
    );
    const runtime = Layer.mergeAll(
      dispatchLayer,
      storeLayer,
      persistence,
      SecureRandom.layerWebCrypto,
      Layer.succeed(WorkbenchWorkflows.WorkflowDatabase, { db }),
      Layer.succeed(GoalProject, {
        find: () => Effect.succeed(ProjectId.make("native-project")),
        resolve: (projectId, directory, title) =>
          Effect.sync(() => {
            options.onResolve?.();
            projectResolutions.push({ projectId, directory, title });
            return ProjectId.make("native-project");
          }).pipe(Effect.tap(() => options.beforeResolve ?? Effect.void)),
      }),
      ServerSettings.layerTest({ workflowsEnabled: options.enabled ?? true }),
      options.modelEnabled === undefined ? Layer.empty : T3AgentDeltaFile.layer(folder),
      Layer.mock(ProviderRegistry.ProviderRegistry)({
        getProviders: Effect.succeed(options.providers ?? [provider]),
      }),
    );
    const rootConversation = ManualRootConversation.layer.pipe(
      Layer.provide(WorkflowStore.layer),
      Layer.provide(Layer.effect(GoalDatabase, makeGoalDatabase(db))),
      Layer.provide(Layer.succeed(WorkflowAgents.WorkflowAgents, agents)),
    );
    const context = yield* Layer.build(
      Layer.mergeAll(ManualDispatch.layer, WorkbenchWorkflows.layer, rootConversation).pipe(
        Layer.provideMerge(runtime),
      ),
    );
    const root = Context.getOption(context, ManualRootConversation.ManualRootConversation);
    const { handler, dispose } = HttpRouter.toWebHandler(
      Layer.mergeAll(
        WorkflowHttp.layer,
        Option.isSome(root)
          ? ManualRootRoutes.layer.pipe(
              Layer.provide(
                Layer.succeed(ManualRootConversation.ManualRootConversation, root.value),
              ),
            )
          : Layer.empty,
        ReviewRoutes.layer.pipe(
          Layer.provide(Layer.succeed(WorkbenchRuntimeReviews.WorkbenchRuntimeReviews, bridge)),
          Layer.provide(Layer.mock(WorkbenchGoals)({ wakePending: Effect.void })),
          Layer.provide(Layer.succeed(ServerConfig.ServerConfig, { ...config, dbPath: filename })),
        ),
      ).pipe(
        Layer.provide(Layer.succeedContext(context)),
        Layer.provide(Layer.succeed(EnvironmentAuth.EnvironmentAuth, auth)),
        Layer.provide(NodeCrypto.layer),
      ),
      { disableLogger: true },
    );
    yield* Effect.addFinalizer(() => Effect.promise(dispose));
    const request = (body: unknown, token: string | null = session.token, endpoint = base) =>
      Effect.promise((signal) =>
        handler(
          new Request(`http://localhost${endpoint}`, {
            method: "POST",
            signal,
            headers: {
              ...(token ? { authorization: `Bearer ${token}` } : {}),
              "content-type": "application/json",
            },
            body: JSON.stringify(body),
          }),
          Context.make(EnvironmentAuth.EnvironmentAuth, auth),
        ),
      );
    const readWorkflow = (suffix: string, token = session.token) =>
      Effect.promise(() =>
        handler(
          new Request(`http://localhost${base.split("/versions/")[0]}${suffix}`, {
            headers: { authorization: `Bearer ${token}` },
          }),
          Context.make(EnvironmentAuth.EnvironmentAuth, auth),
        ),
      );
    const source = (taskId: string, token = session.token, endpoint = base) =>
      Effect.promise(() =>
        handler(
          new Request(`http://localhost${endpoint}/source?${new URLSearchParams({ taskId })}`, {
            headers: { authorization: `Bearer ${token}` },
          }),
          Context.make(EnvironmentAuth.EnvironmentAuth, auth),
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
      readWorkflow,
      source,
      submit,
      root,
      rootStarts,
      rootResult,
      readRoot: (endpoint: string, token = session.token) =>
        Effect.promise(() =>
          handler(
            new Request(`http://localhost${endpoint}`, {
              headers: { authorization: `Bearer ${token}` },
            }),
            Context.make(EnvironmentAuth.EnvironmentAuth, auth),
          ),
        ),
      store,
      started,
      prompts,
      starts,
      runtimeProjects,
      projectResolutions,
      files: Context.get(context, WorkbenchFiles.WorkbenchFiles),
      dispatch: Context.get(context, WorkbenchDispatch.WorkbenchDispatch),
      reviews: bridge,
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
    fileAdmin,
    otherFileAdmin,
    reader,
    otherActor,
    settingsOnly,
    reviseOrganization,
    setProjectTeam: (teamId: string) =>
      db.prepare("UPDATE workbench_projects SET team_id=? WHERE id='project'").run(teamId),
    switchProjectTeam: () => {
      db.exec(
        "INSERT INTO workbench_teams VALUES('replacement-team','replacement-team-request','Hiring','','now','now','admin','admin')",
      );
      db.prepare(
        "INSERT INTO workbench_organization_revisions VALUES('replacement-team',7,?,'admin')",
      ).run(JSON.stringify(organization()));
      db.exec("UPDATE workbench_projects SET team_id='replacement-team' WHERE id='project'");
    },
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
    hasReviewNotice: (taskId: string, attempt: number) =>
      openProjectChatStore(db).has(JSON.stringify([taskId, "review", "review/final", attempt])),
    removeReviewNotice: (taskId: string, attempt: number) =>
      db
        .prepare("DELETE FROM workbench_project_chat_messages WHERE id = ?")
        .run(JSON.stringify([taskId, "review", "review/final", attempt])),
    withWriter: <A, E, R>(action: Effect.Effect<A, E, R>) =>
      Effect.acquireUseRelease(
        Effect.sync(() => db.exec("BEGIN IMMEDIATE")),
        () => action,
        () => Effect.sync(() => db.exec("ROLLBACK")),
      ),
    readReview: (taskId: string) => {
      const database = new NodeSqlite.DatabaseSync(filename);
      try {
        return createWorkbenchReviewSqliteStore(database).getTask(taskId);
      } finally {
        database.close();
      }
    },
  };
});

const live = <Value, Error>(
  test: Effect.Effect<
    Value,
    Error,
    | EnvironmentAuth.EnvironmentAuth
    | ServerConfig.ServerConfig
    | FileSystem.FileSystem
    | Path.Path
    | Scope.Scope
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
        expect(task.snapshot.deliverableStepId).toBe("review");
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
        expect([...server.prompts.values()].join("\n")).toContain(
          "Produce the formal deliverable: Candidate report",
        );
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
      expect(yield* Effect.promise(() => response.json())).toMatchObject({
        error: { code: "dispatch.revision.required", stepId: "review" },
      });
      expect(yield* server.store.intents).toEqual([]);
      expect(yield* server.workflows.list()).toEqual([]);
    }),
  ),
);

it.live(
  "applies a live wildcard review rule and accepts a confirmed revision with review coverage",
  () =>
    live(
      Effect.gen(function* () {
        const fixture = yield* harness();
        const current = organization();
        current.organization.nodes.push({
          ...structuredClone(current.organization.nodes[0]!),
          id: "human-reviewer",
          name: "Human reviewer",
          parentIds: ["root"],
          assignee: { kind: "person", personId: "actual-admin" },
        });
        current.organization.nodes[0]!.reviewRules = [
          { taskType: "*", reviewerNodeId: "human-reviewer", required: true },
        ];
        fixture.reviseOrganization(8, current);
        const server = yield* fixture.boot({ blocked: true });
        const requestId = "wildcard-review";
        const refused = yield* server.request({ requestId, input });
        expect(refused.status).toBe(422);
        expect(yield* Effect.promise(() => refused.json())).toMatchObject({
          error: { code: "dispatch.revision.required", stepId: "review" },
        });
        expect(yield* server.workflows.list()).toEqual([]);
        const draft = yield* Effect.promise(() => fixture.author.startRevision("workflow", 1));
        const execution = draft.steps[0]!;
        draft.memberIds.push("human-reviewer");
        draft.inputFields.push({
          key: "priority",
          label: "Priority",
          kind: "shortText",
          required: true,
          description: "",
        });
        draft.steps.push({
          ...execution,
          id: "human_review",
          ownerId: "human-reviewer",
          mode: "humanReview",
          dependsOn: [execution.id],
          config: {
            ...execution.config,
            inputRefs: [{ kind: "step", stepId: execution.id }],
            outputKey: "approval",
            producesDeliverable: false,
          },
        });
        expect(
          yield* Effect.promise(() =>
            fixture.author.confirmDraft("workflow", draft.revision, draft),
          ),
        ).toMatchObject({ ok: true, value: { versionNumber: 2 } });
        const revised = fixture.base.replace("/1/dispatch", "/2/dispatch");
        expect(
          (yield* server.request({ requestId, input }, fixture.session.token, revised)).status,
        ).toBe(422);
        const accepted = yield* server.request(
          { requestId, input: { ...input, priority: "urgent" } },
          fixture.session.token,
          revised,
        );
        expect(accepted.status).toBe(200);
        const result = receipt(yield* Effect.promise(() => accepted.json()));
        expect((yield* server.store.get(result.taskId)).snapshot).toMatchObject({
          workflowVersionId: "workflow/v2",
          organizationRevision: 8,
          review: { reviewerId: "actual-admin" },
        });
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

it.live("does not treat an enabled configured-only custom model as verified", () =>
  live(
    Effect.gen(function* () {
      const fixture = yield* harness();
      const server = yield* fixture.boot({
        modelEnabled: true,
        providers: [
          { ...provider, models: provider.models.map((model) => ({ ...model, isCustom: true })) },
        ],
      });
      const response = yield* server.request({ requestId: "configured-only-model", input });
      expect(response.status).toBe(422);
      expect(yield* server.store.intents).toEqual([]);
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

it.live.each(["/missing/manual-dispatch-http-work-directory"])(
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

it.live("provisions a native workspace when the business project has no configured directory", () =>
  live(
    Effect.gen(function* () {
      const fixture = yield* harness();
      fixture.setWorkDirectory(null);
      const server = yield* fixture.boot();
      const result = yield* server.submit("provision-directory");
      expect(server.projectResolutions).toEqual([
        { projectId: "project", directory: null, title: "Hiring" },
      ]);
      expect((yield* server.store.get(result.taskId)).snapshot.runtimeProjectId).toBe(
        "native-project",
      );
      yield* Deferred.await(server.started);
      expect([...server.runtimeProjects.values()]).toEqual(["native-project"]);
    }),
  ),
);

it.live(
  "rejects an organization change during native workspace preflight without consuming the retry key",
  () =>
    live(
      Effect.gen(function* () {
        const fixture = yield* harness();
        let changeOrganization = true;
        const server = yield* fixture.boot({
          onResolve: () => {
            if (!changeOrganization) return;
            changeOrganization = false;
            fixture.reviseOrganization(8, organization("Renamed reviewer"));
          },
        });
        const rejected = yield* server.request({ requestId: "preflight-revision", input });
        expect(rejected.status).toBe(409);
        expect(yield* Effect.promise(() => rejected.json())).toMatchObject({
          error: { code: "dispatch.context.changed" },
        });
        expect(yield* server.store.intents).toEqual([]);
        expect(yield* server.store.unsettled).toEqual([]);
        expect(yield* server.workflows.list()).toEqual([]);
        expect(server.starts).toEqual([]);
        const accepted = yield* server.submit("preflight-revision");
        expect((yield* server.store.get(accepted.taskId)).snapshot.organizationRevision).toBe(8);
        expect(yield* server.workflows.list()).toHaveLength(1);
        expect(server.projectResolutions).toHaveLength(2);
      }),
    ),
);

it.live(
  "rejects a team switch during workspace preflight even when both teams have the same revision",
  () =>
    live(
      Effect.gen(function* () {
        const fixture = yield* harness();
        let changeTeam = true;
        const server = yield* fixture.boot({
          onResolve: () => {
            if (!changeTeam) return;
            changeTeam = false;
            fixture.switchProjectTeam();
          },
        });
        const rejected = yield* server.request({ requestId: "preflight-team", input });
        expect(rejected.status).toBe(409);
        expect(yield* Effect.promise(() => rejected.json())).toMatchObject({
          error: { code: "dispatch.context.changed" },
        });
        expect(yield* server.store.intents).toEqual([]);
        expect(yield* server.store.unsettled).toEqual([]);
        expect(yield* server.workflows.list()).toEqual([]);
        expect(server.starts).toEqual([]);
        const incompatible = yield* server.request({ requestId: "preflight-team", input });
        expect(incompatible.status).toBe(422);
        expect(yield* server.store.intents).toEqual([]);
        expect(yield* server.workflows.list()).toEqual([]);
        fixture.setProjectTeam("team");
        const accepted = yield* server.submit("preflight-team");
        expect((yield* server.store.get(accepted.taskId)).snapshot).toMatchObject({
          teamId: "team",
          organizationRevision: 7,
        });
        expect(yield* server.workflows.list()).toHaveLength(1);
        expect(server.projectResolutions).toHaveLength(2);
      }),
    ),
);

it.live.each(["captured", "foreign-project", "foreign-owner", "missing"])(
  "validates structured agent file output against real task materials (%s)",
  (kind) =>
    live(
      Effect.gen(function* () {
        const fixture = yield* harness();
        let materialId = "missing-material";
        const server = yield* fixture.boot({
          output: () => ({
            text: "Saved candidate report",
            files: [{ materialId, name: "report.txt" }],
          }),
        });
        const stage = (projectId: string, userId: string) =>
          server.files.stage({
            scope: { kind: "project", projectId },
            actor: { kind: "workbench-admin", userId },
            file: {
              name: "source.txt",
              mimeType: "text/plain",
              bytes: new TextEncoder().encode("candidate evidence"),
            },
          });
        const own = yield* stage("project", "actual-admin");
        if (kind === "captured") materialId = own.materialId;
        if (kind === "foreign-project")
          materialId = (yield* stage("other", "actual-admin")).materialId;
        if (kind === "foreign-owner")
          materialId = (yield* stage("project", "other-admin")).materialId;
        const submitted = yield* server.request({
          requestId: "structured-output",
          input,
          materialIds: [own.materialId],
        });
        expect(submitted.status).toBe(200);
        const result = receipt(yield* Effect.promise(() => submitted.json()));
        const ended = yield* server.workflows.waitFor(
          result.runId,
          (run) => run.status !== "running" && run.status !== "waiting",
        );
        yield* server.dispatch.recover();
        const saved = yield* server.files.result({
          projectId: "project",
          taskId: result.taskId,
          actor: { kind: "workbench-admin", userId: "actual-admin" },
        });
        if (kind === "captured") {
          expect(ended.status).toBe("completed");
          expect(saved).toMatchObject({
            taskStatus: "completed",
            receipt: {
              state: "saved",
              taskId: result.taskId,
              attemptId: result.runId,
              text: "Saved candidate report",
              files: [
                {
                  materialId: own.materialId,
                  name: own.name,
                  projectId: "project",
                  taskId: result.taskId,
                  digest: own.digest,
                  sizeBytes: own.sizeBytes,
                },
              ],
            },
          });
          expect(saved.receipt?.files).toHaveLength(1);
          expect(yield* server.store.result(result.taskId)).toMatchObject({
            taskId: result.taskId,
            text: "Saved candidate report",
          });
        } else {
          expect(ended.status).not.toBe("completed");
          expect(saved.receipt).toBeUndefined();
          expect(saved.taskStatus).not.toBe("completed");
          expect(yield* server.store.result(result.taskId)).toBeUndefined();
        }
      }),
    ),
);

it.live(
  "routes deputy review returns through durable attempts and saves only the approved reworked report",
  () =>
    live(
      Effect.gen(function* () {
        const fixture = yield* harness({ reviewed: true });
        const server = yield* fixture.boot({ output: (key) => key });
        const result = yield* server.submit("review-rework");
        const firstWait = "review/final";
        const secondWait = "review/final/attempt/2";
        const first = yield* server.workflows.waitFor(
          result.runId,
          (run) =>
            run.detail === firstWait || (run.status !== "running" && run.status !== "waiting"),
        );
        expect(first.status).toBe("waiting");
        expect(fixture.hasReviewNotice(result.taskId, 1)).toBe(true);
        fixture.removeReviewNotice(result.taskId, 1);
        const detail = yield* fixture.withWriter(server.reviews.read(result.taskId));
        expect(detail?.reviews).toMatchObject([{ attempt: 1, status: "open" }]);
        expect((yield* server.store.get(result.taskId)).snapshot.review).toMatchObject({
          reviewerId: "actual-admin",
          ownerNodeId: "human-reviewer",
          stepId: "final",
        });
        expect(fixture.readReview(result.taskId)).toMatchObject({
          stepRuns: {
            draft: { attempt: 1, status: "succeeded" },
            independent: { attempt: 1, status: "succeeded" },
            final: { attempt: 1, status: "succeeded" },
          },
          reviews: [
            {
              stepId: "review/final",
              attempt: 1,
              status: "open",
              assignedReviewerId: "actual-admin",
            },
          ],
        });
        expect(yield* server.store.result(result.taskId)).toBeUndefined();
        const decision = {
          taskId: result.taskId,
          stepId: "review/final",
          attempt: 1,
          decision: "return",
          returnToStepId: "draft",
          reason: "Correct the source evidence",
          requestId: "deputy-return",
          actorId: "forged-review-owner",
        };
        const denied = yield* server.request(
          decision,
          fixture.reader.token,
          "/api/workbench/reviews/decide",
        );
        expect(denied.status, yield* Effect.promise(() => denied.text())).toBe(403);
        expect(fixture.readReview(result.taskId)?.reviews[0]?.status).toBe("open");
        const returned = yield* server.request(
          decision,
          fixture.otherActor.token,
          "/api/workbench/reviews/decide",
        );
        expect(returned.status).toBe(200);
        const returnedBody: unknown = yield* Effect.promise(() => returned.json());
        expect(returnedBody).toMatchObject({
          review: {
            status: "returned",
            attempt: 1,
            assignedReviewerId: "actual-admin",
            decidedByActorId: "other-admin",
            returnToStepId: "draft",
            reason: decision.reason,
            requestId: decision.requestId,
          },
        });
        const second = yield* server.workflows.waitFor(
          result.runId,
          (run) =>
            run.detail === secondWait || (run.status !== "running" && run.status !== "waiting"),
        );
        expect(second.status).toBe("waiting");
        expect(fixture.hasReviewNotice(result.taskId, 1)).toBe(false);
        expect(fixture.hasReviewNotice(result.taskId, 2)).toBe(true);
        const reworked = fixture.readReview(result.taskId);
        expect(reworked).toMatchObject({
          stepRuns: {
            draft: { attempt: 2, status: "succeeded" },
            final: { attempt: 2, status: "succeeded" },
            independent: { attempt: 1, status: "succeeded" },
            "review/final": { attempt: 2, status: "waitingReview" },
          },
        });
        expect(reworked?.reviews).toEqual([
          expect.objectContaining({
            attempt: 1,
            status: "returned",
            decidedByActorId: "other-admin",
          }),
          expect.objectContaining({
            attempt: 2,
            status: "open",
            assignedReviewerId: "actual-admin",
          }),
        ]);
        expect(
          server.starts.map((start) => start.key.replace(`${result.runId}/`, "")).sort(),
        ).toEqual(
          [
            "step/draft/0",
            "step/draft/attempt/2/0",
            "step/final/0",
            "step/final/attempt/2/0",
            "step/independent/0",
          ].sort(),
        );
        expect(
          server.starts
            .filter((start) => start.prompt.includes('"review":'))
            .map((start) => start.prompt),
        ).toEqual([
          expect.stringContaining(decision.reason),
          expect.stringContaining(decision.reason),
        ]);
        yield* server.dispatch.recover();
        expect(yield* server.store.result(result.taskId)).toBeUndefined();
        const stale = yield* server.request(
          {
            taskId: result.taskId,
            stepId: "review/final",
            attempt: 1,
            decision: "approve",
            requestId: "stale-approval",
          },
          fixture.session.token,
          "/api/workbench/reviews/decide",
        );
        expect(stale.status).toBe(409);
        const approval = {
          taskId: result.taskId,
          stepId: "review/final",
          attempt: 2,
          decision: "approve",
          requestId: "approve-reworked",
        };
        const approved = yield* server.request(
          approval,
          fixture.session.token,
          "/api/workbench/reviews/decide",
        );
        expect(approved.status).toBe(200);
        expect(yield* Effect.promise(() => approved.json())).toMatchObject({
          review: {
            attempt: 2,
            status: "approved",
            assignedReviewerId: "actual-admin",
            decidedByActorId: "actual-admin",
          },
        });
        const completed = yield* server.workflows.waitFor(
          result.runId,
          (run) => run.status !== "running" && run.status !== "waiting",
        );
        expect(completed.status).toBe("completed");
        yield* server.dispatch.recover();
        expect((yield* server.store.get(result.taskId)).status).toBe("completed");
        const formal = yield* server.store.result(result.taskId);
        expect(formal).toMatchObject({
          taskId: result.taskId,
          summary: `${result.runId}/step/final/attempt/2/0`,
          text: `${result.runId}/step/final/attempt/2/0`,
        });
        expect(formal?.resultId).toBeTruthy();
        expect(
          yield* server.files.result({
            projectId: "project",
            taskId: result.taskId,
            actor: { kind: "workbench-admin", userId: "actual-admin" },
          }),
        ).toMatchObject({
          taskStatus: "completed",
          receipt: {
            state: "saved",
            taskId: result.taskId,
            attemptId: result.runId,
            text: `${result.runId}/step/final/attempt/2/0`,
            files: [],
          },
        });
        const retried = yield* server.request(
          approval,
          fixture.anotherSession.token,
          "/api/workbench/reviews/decide",
        );
        expect(retried.status).toBe(200);
        yield* server.dispatch.recover();
        expect(yield* server.store.result(result.taskId)).toEqual(formal);
        expect(fixture.readReview(result.taskId)?.reviews).toHaveLength(2);
        expect(server.starts).toHaveLength(5);
      }),
    ),
);

it.live("recovers the second durable review attempt after rebuilding the SQLite runtime", () =>
  live(
    Effect.gen(function* () {
      const fixture = yield* harness({ reviewed: true });
      const launched = yield* Effect.scoped(
        Effect.gen(function* () {
          const server = yield* fixture.boot({ output: (key) => key });
          const result = yield* server.submit("review-restart");
          const first = yield* server.workflows.waitFor(
            result.runId,
            (run) =>
              run.detail === "review/final" ||
              (run.status !== "running" && run.status !== "waiting"),
          );
          expect(first.status).toBe("waiting");
          const returned = yield* server.request(
            {
              taskId: result.taskId,
              stepId: "review/final",
              attempt: 1,
              decision: "return",
              returnToStepId: "draft",
              reason: "Recheck the evidence",
              requestId: "return-before-restart",
            },
            fixture.otherActor.token,
            "/api/workbench/reviews/decide",
          );
          expect(returned.status).toBe(200);
          const second = yield* server.workflows.waitFor(
            result.runId,
            (run) =>
              run.detail === "review/final/attempt/2" ||
              (run.status !== "running" && run.status !== "waiting"),
          );
          expect(second.status).toBe("waiting");
          expect(server.starts).toHaveLength(5);
          expect(yield* server.store.result(result.taskId)).toBeUndefined();
          return result;
        }),
      );
      fixture.reopen();
      yield* Effect.scoped(
        Effect.gen(function* () {
          const server = yield* fixture.boot({ retiredExecutor: true });
          expect((yield* server.workflows.get(launched.runId)).run).toMatchObject({
            status: "waiting",
            retired: true,
          });
          const snapshot = yield* server.readRoot(`/api/workbench/tasks/${launched.taskId}/review`);
          expect(snapshot.status).toBe(200);
          expect(yield* Effect.promise(() => snapshot.json())).toMatchObject({
            canOperate: false,
            actionableReviewCount: 0,
            task: {
              reviews: [
                { attempt: 1, status: "returned" },
                { attempt: 2, status: "open" },
              ],
            },
          });
          const approve = yield* server.request(
            { taskId: launched.taskId, stepId: "review/final", attempt: 2, decision: "approve" },
            fixture.anotherSession.token,
            "/api/workbench/reviews/decide",
          );
          expect(approve.status).toBe(409);
          expect(yield* Effect.promise(() => approve.json())).toMatchObject({
            error: { code: "review_read_only" },
          });
          const replay = yield* server.request(
            {
              taskId: launched.taskId,
              stepId: "review/final",
              attempt: 1,
              decision: "return",
              returnToStepId: "draft",
              reason: "Recheck the evidence",
              requestId: "return-before-restart",
            },
            fixture.otherActor.token,
            "/api/workbench/reviews/decide",
          );
          expect(replay.status).toBe(200);
          expect(yield* Effect.promise(() => replay.json())).toMatchObject({
            review: { attempt: 1, status: "returned", requestId: "return-before-restart" },
          });
          expect(server.starts).toEqual([]);
        }),
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          const server = yield* fixture.boot({ output: (key) => key });
          expect(
            yield* server.submit("review-restart", input, fixture.anotherSession.token),
          ).toEqual(launched);
          const pending = yield* server.workflows.waitFor(
            launched.runId,
            (run) =>
              run.detail === "review/final/attempt/2" ||
              (run.status !== "running" && run.status !== "waiting"),
          );
          expect(pending.status).toBe("waiting");
          expect(fixture.readReview(launched.taskId)).toMatchObject({
            stepRuns: {
              draft: { attempt: 2, status: "succeeded" },
              final: { attempt: 2, status: "succeeded" },
              independent: { attempt: 1, status: "succeeded" },
            },
          });
          const approved = yield* server.request(
            {
              taskId: launched.taskId,
              stepId: "review/final",
              attempt: 2,
              decision: "approve",
              requestId: "approve-after-restart",
            },
            fixture.anotherSession.token,
            "/api/workbench/reviews/decide",
          );
          expect(approved.status).toBe(200);
          const completed = yield* server.workflows.waitFor(
            launched.runId,
            (run) => run.status !== "running" && run.status !== "waiting",
          );
          expect(completed.status).toBe("completed");
          yield* server.dispatch.recover();
          expect(yield* server.store.result(launched.taskId)).toMatchObject({
            taskId: launched.taskId,
            text: `${launched.runId}/step/final/attempt/2/0`,
          });
          expect(fixture.readReview(launched.taskId)?.reviews).toEqual([
            expect.objectContaining({
              attempt: 1,
              status: "returned",
              decidedByActorId: "other-admin",
            }),
            expect.objectContaining({
              attempt: 2,
              status: "approved",
              decidedByActorId: "actual-admin",
            }),
          ]);
          expect(server.starts).toEqual([]);
          expect(server.projectResolutions).toEqual([]);
          expect(yield* server.workflows.list()).toHaveLength(1);
        }),
      );
    }),
  ),
);

it.live("does not let a raw runtime approval replace an open durable business review", () =>
  live(
    Effect.gen(function* () {
      const fixture = yield* harness({ reviewed: true });
      const server = yield* fixture.boot();
      const result = yield* server.submit("raw-approval");
      const waiting = yield* server.workflows.waitFor(
        result.runId,
        (run) =>
          run.detail === "review/final" || (run.status !== "running" && run.status !== "waiting"),
      );
      expect(waiting.status).toBe("waiting");
      const raw = yield* server.workflows
        .answer(result.runId, "review/final", { choice: "approve" }, { label: "actual-admin" })
        .pipe(Effect.result);
      expect(raw._tag).toBe("Failure");
      expect((yield* server.workflows.get(result.runId)).run.status).toBe("waiting");
      expect(yield* server.store.result(result.taskId)).toBeUndefined();
      expect(fixture.readReview(result.taskId)?.reviews).toEqual([
        expect.objectContaining({ attempt: 1, status: "open", assignedReviewerId: "actual-admin" }),
      ]);
      expect(fixture.readReview(result.taskId)?.reviews[0]?.decidedByActorId).toBeUndefined();
      expect(server.starts).toHaveLength(3);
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

it.live.each([
  { tools: [], tokenLimit: null },
  { tools: ["read"], tokenLimit: null },
  { tools: null, tokenLimit: 8000 },
])(
  "refuses pinned organization policy %j even after current organization selects provider defaults",
  (policy) =>
    live(
      Effect.gen(function* () {
        const fixture = yield* harness({ policy });
        fixture.reviseOrganization(8, organization());
        const server = yield* fixture.boot();
        const response = yield* server.request({ requestId: "pinned-policy", input });
        expect(response.status).toBe(422);
        expect(yield* Effect.promise(() => response.json())).toMatchObject({
          error: { stepId: "review", message: expect.stringMatching(/enforce|token|tool/i) },
        });
        expect(yield* server.store.intents).toEqual([]);
        expect(yield* server.workflows.list()).toEqual([]);
        expect([...server.prompts.values()]).toEqual([]);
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
          message: expect.stringMatching(/Step .*fixture-agent.*(?:token|tool).*enforcement/i),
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

it.live(
  "previews a draft without confirming, then commits confirmation and dispatch together",
  () =>
    live(
      Effect.gen(function* () {
        const fixture = yield* harness({ firstDispatch: true });
        const server = yield* fixture.boot({ blocked: true });
        const attachment = yield* server.files.stage({
          scope: { kind: "project", projectId: "project" },
          actor: { kind: "workbench-admin", userId: "actual-admin" },
          file: {
            name: "resume.txt",
            mimeType: "text/plain",
            bytes: new TextEncoder().encode("candidate evidence"),
          },
        });
        const saved = yield* Effect.promise(() =>
          fixture.author.saveDraft({
            ...fixture.confirmedDraft,
            materials: [{ id: attachment.materialId, fileName: "resume.txt" }],
          }),
        );
        if (!saved.ok) throw new Error(JSON.stringify(saved.problems));
        const preview = yield* server.readWorkflow("/first-dispatch");
        expect(preview.status).toBe(200);
        expect(yield* Effect.promise(() => preview.json())).toMatchObject({
          draftRevision: saved.value.revision,
          versionNumber: 1,
          deliverable: "Candidate report",
          materials: [{ materialId: attachment.materialId, name: "resume.txt" }],
          form: {
            fields: expect.arrayContaining([
              {
                id: "resume",
                label: "Resume",
                kind: "file",
                required: true,
                help: "Candidate evidence",
              },
            ]),
          },
        });
        const endpoint = fixture.base.replace("/versions/1/dispatch", "/first-dispatch");
        const command = { requestId: "first", draftRevision: saved.value.revision, input };
        expect((yield* server.request(command, fixture.settingsOnly.token, endpoint)).status).toBe(
          403,
        );
        expect((yield* server.request(command, fixture.session.token, endpoint)).status).toBe(422);
        expect(
          (yield* server.request(
            { ...command, input: { ...input, resume: "missing" }, materialIds: ["missing"] },
            fixture.session.token,
            endpoint,
          )).status,
        ).toBe(422);
        expect((yield* server.readWorkflow("/versions/1")).status).toBe(404);
        expect(yield* server.store.intents).toEqual([]);
        expect(yield* server.workflows.list()).toEqual([]);

        fixture.reviseOrganization(8);
        const accepted = {
          ...command,
          input: { ...input, resume: attachment.materialId },
          materialIds: [attachment.materialId],
          fieldMaterialIds: { resume: [attachment.materialId] },
        };
        const [response, repeated] = yield* Effect.all(
          [
            server.request(accepted, fixture.session.token, endpoint),
            server.request(accepted, fixture.anotherSession.token, endpoint),
          ],
          { concurrency: 2 },
        );
        expect(response.status).toBe(200);
        const result = receipt(yield* Effect.promise(() => response.json()));
        expect(yield* server.store.get(result.taskId)).toMatchObject({
          workflowVersionId: "workflow/v1",
          input: accepted.input,
          materialIds: accepted.materialIds,
          snapshot: { organizationRevision: 8, fieldMaterialIds: accepted.fieldMaterialIds },
        });
        const confirmed = yield* server.readWorkflow("/versions/1");
        expect(yield* Effect.promise(() => confirmed.json())).toMatchObject({
          deliverable: "Candidate report",
          confirmedBy: expect.stringMatching(/^actual-admin:/),
          teamGraph: { revision: 8 },
        });
        expect(repeated.status).toBe(200);
        expect(yield* Effect.promise(() => repeated.json())).toEqual(result);
        const retry = yield* server.request(accepted, fixture.anotherSession.token, endpoint);
        expect(yield* Effect.promise(() => retry.json())).toEqual(result);
        const foreign = yield* server.request(accepted, fixture.otherActor.token, endpoint);
        expect(foreign.status).toBe(409);
        expect(yield* Effect.promise(() => foreign.json())).toMatchObject({
          error: { code: "dispatch.draft.changed" },
        });
        expect(
          (yield* server.request(
            { ...accepted, requestId: "other" },
            fixture.session.token,
            endpoint,
          )).status,
        ).toBe(409);
        expect(yield* server.workflows.list()).toHaveLength(1);
      }),
    ),
);

it.live("commits just one first dispatch when distinct requests validate the same draft", () =>
  live(
    Effect.gen(function* () {
      const fixture = yield* harness({ firstDispatch: true });
      const validated = yield* Deferred.make<void>();
      const confirm = yield* Deferred.make<void>();
      const launchRequested = yield* Deferred.make<void>();
      const launch = yield* Deferred.make<void>();
      const rejected = yield* Deferred.make<Response>();
      let arrivals = 0;
      const server = yield* fixture.boot({
        blocked: true,
        beforeResolve: Effect.gen(function* () {
          if (++arrivals === 2) yield* Deferred.succeed(validated, undefined);
          yield* Deferred.await(confirm);
        }),
        beforeStart: Deferred.succeed(launchRequested, undefined).pipe(
          Effect.andThen(Deferred.await(launch)),
        ),
      });
      const attachment = yield* server.files.stage({
        scope: { kind: "project", projectId: "project" },
        actor: { kind: "workbench-admin", userId: "actual-admin" },
        file: {
          name: "resume.txt",
          mimeType: "text/plain",
          bytes: new TextEncoder().encode("fixture evidence"),
        },
      });
      const endpoint = fixture.base.replace("/versions/1/dispatch", "/first-dispatch");
      const responses = yield* Effect.forEach(["left", "right"], (requestId) =>
        Effect.forkScoped(
          server
            .request(
              {
                requestId,
                draftRevision: fixture.confirmedDraft.revision,
                input: { ...input, resume: attachment.materialId },
                materialIds: [attachment.materialId],
              },
              fixture.session.token,
              endpoint,
            )
            .pipe(Effect.tap((response) => Deferred.succeed(rejected, response))),
        ),
      );
      yield* Deferred.await(validated);
      expect(yield* server.store.intents).toEqual([]);
      expect((yield* server.readWorkflow("/versions/1")).status).toBe(404);
      yield* Deferred.succeed(confirm, undefined);
      const conflict = yield* Deferred.await(rejected);
      expect(conflict.status).toBe(409);
      expect(yield* Effect.promise(() => conflict.clone().json())).toMatchObject({
        error: { code: "dispatch.draft.changed" },
      });
      yield* Deferred.await(launchRequested);
      expect((yield* server.readWorkflow("/versions/1")).status).toBe(200);
      expect((yield* server.readWorkflow("/versions/2")).status).toBe(404);
      const intents = yield* server.store.intents;
      expect(intents).toHaveLength(1);
      expect(yield* server.workflows.list()).toEqual([]);

      yield* Deferred.succeed(launch, undefined);
      const [left, right] = yield* Effect.forEach(responses, Fiber.join);
      expect([left!.status, right!.status].sort()).toEqual([200, 409]);
      const accepted = left!.status === 200 ? left! : right!;
      const result = receipt(yield* Effect.promise(() => accepted.json()));
      expect(result.taskId).toBe(intents[0]?.taskId);
      expect(yield* server.store.intents).toEqual([]);
      expect(yield* server.workflows.list()).toMatchObject([{ runId: result.runId }]);
    }),
  ),
);

it.live(
  "keeps first-dispatch receipts separate for sessions with a shared credential subject",
  () =>
    live(
      Effect.gen(function* () {
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        const grant = {
          subject: "one-time-token",
          scopes: [
            AuthSettingsWriteScope,
            AuthOrchestrationOperateScope,
            AuthOrchestrationReadScope,
          ],
        };
        const origin = yield* auth.issueSession(grant);
        const unrelated = yield* auth.issueSession(grant);
        const fixture = yield* harness({ firstDispatch: true });
        const endpoint = fixture.base.replace("/versions/1/dispatch", "/first-dispatch");
        const saved = yield* Effect.promise(() =>
          fixture.author.saveDraft({
            ...fixture.confirmedDraft,
            inputFields: fixture.confirmedDraft.inputFields.filter(
              (field) => field.kind !== "file",
            ),
          }),
        );
        if (!saved.ok) throw new Error("Could not save the test draft");
        const command = { requestId: "first", draftRevision: saved.value.revision, input };
        const accepted = yield* Effect.scoped(
          Effect.gen(function* () {
            const server = yield* fixture.boot({ blocked: true });
            const response = yield* server.request(command, origin.token, endpoint);
            expect(response.status).toBe(200);
            return receipt(yield* Effect.promise(() => response.json()));
          }),
        );
        const server = yield* fixture.boot({ blocked: true });
        const foreign = yield* server.request(command, unrelated.token, endpoint);
        expect(foreign.status).toBe(409);
        expect(yield* Effect.promise(() => foreign.json())).not.toHaveProperty("taskId");
        const retry = yield* server.request(command, origin.token, endpoint);
        expect(yield* Effect.promise(() => retry.json())).toEqual(accepted);
        expect(yield* server.workflows.list()).toHaveLength(1);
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

it.live(
  "resumes a manual root turn across restart and refuses out-of-scope sends before creating turns",
  () =>
    live(
      Effect.gen(function* () {
        const fixture = yield* harness();
        const first = yield* Effect.scoped(
          Effect.gen(function* () {
            const server = yield* fixture.boot({
              blocked: true,
              rootConversation: { blockResult: true },
            });
            const { taskId } = yield* server.submit("manual-root");
            yield* Deferred.await(server.started);
            const base = `/api/workbench/projects/project/tasks/${taskId}/root-conversation`;
            fixture.reviseOrganization(8, organization("New root name", "unavailable-agent"));
            const stage = (projectId: string, userId: string) =>
              server.files.stage({
                scope: { kind: "project", projectId },
                actor: { kind: "workbench-admin", userId },
                file: {
                  name: "evidence.txt",
                  mimeType: "text/plain",
                  bytes: new TextEncoder().encode("candidate evidence"),
                },
              });
            const material = yield* stage("project", "actual-admin");
            const otherProject = yield* stage("other", "actual-admin");
            const otherOwner = yield* stage("project", "other-admin");
            const body = {
              requestId: "root-1",
              text: "补充候选人材料",
              materialIds: [material.materialId],
            };
            for (const [caseIndex, [endpoint, payload, token, status]] of (
              [
                [`${base}/messages`, body, null, 401],
                [`${base}/messages`, body, fixture.settingsOnly.token, 403],
                [`${base}/messages`, body, fixture.session.token, 403],
                [`${base}/messages`, { ...body, nodeId: "root" }, fixture.fileAdmin.token, 400],
                [
                  `${base}/messages`,
                  { ...body, threadId: "internal" },
                  fixture.fileAdmin.token,
                  400,
                ],
                [`${base}/messages?stepId=leaf`, body, fixture.fileAdmin.token, 400],
                [`${base}/retry`, { threadId: "internal" }, fixture.fileAdmin.token, 400],
                [`${base}/retry?threadId=internal`, {}, fixture.fileAdmin.token, 400],
                [
                  `${base.replace("/project/", "/other/")}/messages`,
                  body,
                  fixture.fileAdmin.token,
                  404,
                ],
                [
                  `${base.replace(taskId, "internal-thread")}/messages`,
                  body,
                  fixture.fileAdmin.token,
                  404,
                ],
                [
                  `${base}/messages`,
                  { ...body, materialIds: [otherProject.materialId] },
                  fixture.fileAdmin.token,
                  404,
                ],
                [
                  `${base}/messages`,
                  { ...body, materialIds: [otherOwner.materialId] },
                  fixture.fileAdmin.token,
                  404,
                ],
                [`${base}/messages`, body, fixture.otherFileAdmin.token, 404],
              ] as const
            ).entries()) {
              expect(
                (yield* server.request(payload, token, endpoint)).status,
                `${endpoint} case ${status} at index ${caseIndex}`,
              ).toBe(status);
            }
            const before = yield* server.readRoot(base);
            expect(yield* Effect.promise(() => before.json())).toMatchObject({
              conversation: [],
              replyPending: false,
            });
            expect(server.rootStarts).toEqual([]);
            expect(
              (yield* server.request(body, fixture.fileAdmin.token, `${base}/messages`)).status,
            ).toBe(202);
            const turn = yield* Deferred.await(server.rootResult);
            expect(server.rootStarts).toHaveLength(1);
            expect(server.rootStarts[0]).toMatchObject({
              thread: undefined,
              origin: { workflow: MANUAL_ROOT_CONVERSATION_ORIGIN, runId: taskId, step: "root" },
              model: { instanceId: "fixture-agent", model: "fixture-model" },
              materials: {
                projectId: "project",
                taskId,
                ownerId: "actual-admin",
                materialIds: [material.materialId],
              },
            });
            expect(server.rootStarts[0]?.title).not.toContain("New root name");
            expect(turn.threadId).not.toBe(`thread/${server.starts[0]?.key}`);
            expect(
              (yield* server.request(
                { ...body, text: "changed" },
                fixture.fileAdmin.token,
                `${base}/messages`,
              )).status,
            ).toBe(409);
            return { taskId, turn, body, base };
          }),
        );
        fixture.reopen();
        const server = yield* fixture.boot({ rootConversation: {} });
        expect(yield* Deferred.await(server.rootResult)).toEqual(first.turn);
        expect(server.rootStarts).toEqual([]);
        const root = Option.getOrThrow(server.root);
        const read = root.read("project", first.taskId);
        const settled = root.changes.pipe(
          Stream.filter((id) => id === first.taskId),
          Stream.mapEffect(() => read),
          Stream.filter((snapshot) => !snapshot.replyPending),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        const recovered = yield* settled;
        expect(recovered.conversation).toMatchObject([
          {
            role: "user",
            text: first.body.text,
            actorId: "actual-admin",
            materialIds: first.body.materialIds,
          },
          { role: "assistant", actorId: "root", text: expect.stringContaining(first.turn.turnId) },
        ]);
        expect(
          (yield* server.request(first.body, fixture.fileAdmin.token, `${first.base}/messages`))
            .status,
        ).toBe(202);
        expect(
          (yield* server.request(
            { requestId: "root-2", text: "现在进度如何？" },
            fixture.fileAdmin.token,
            `${first.base}/messages`,
          )).status,
        ).toBe(202);
        const continued = yield* settled;
        expect(continued.conversation).toHaveLength(4);
        expect(server.rootStarts).toHaveLength(1);
        expect(server.rootStarts[0]).toMatchObject({
          thread: first.turn.threadId,
          freshContext: true,
          prompt: expect.stringContaining("Treat the task context as read-only"),
        });
        expect(server.rootStarts[0]?.prompt).toContain("Dispatch inputs:");
        expect(server.rootStarts[0]?.prompt).toContain("补充候选人材料");
        expect(server.rootStarts[0]?.prompt).toContain("现在进度如何？");
        expect(
          (yield* server.request(
            { requestId: "root-3", text: "仅询问当前进度" },
            fixture.session.token,
            `${first.base}/messages`,
          )).status,
        ).toBe(202);
        yield* settled;
        expect(server.rootStarts[1]).toMatchObject({ freshContext: true });
        expect(server.rootStarts[1]?.materials).toBeUndefined();
        expect(server.rootStarts[1]?.prompt).not.toContain("补充候选人材料");
        expect(server.rootStarts[1]?.prompt).not.toContain("现在进度如何？");
        expect(server.rootStarts[1]?.prompt).toContain("仅询问当前进度");
      }),
    ),
);

it.live("keeps completed multi-file dispatch bindings when redispatch drops a field", () =>
  live(
    Effect.gen(function* () {
      const fixture = yield* harness({ firstDispatch: true });
      const draft = fixture.confirmedDraft;
      const saved = yield* Effect.promise(() =>
        fixture.author.saveDraft({
          ...draft,
          inputFields: [
            ...draft.inputFields,
            {
              key: "evidence",
              label: "Evidence",
              kind: "file",
              required: false,
              description: "",
            },
          ],
        }),
      );
      if (!saved.ok) throw new Error(JSON.stringify(saved.problems));
      const confirmed = yield* Effect.promise(() => fixture.author.confirmDraft("workflow"));
      expect(confirmed).toMatchObject({ ok: true, value: { versionNumber: 1 } });
      const server = yield* fixture.boot();
      const stage = (name: string) =>
        server.files
          .stage({
            scope: { kind: "project", projectId: "project" },
            actor: { kind: "workbench-admin", userId: "actual-admin" },
            file: { name, mimeType: "text/plain", bytes: new TextEncoder().encode(name) },
          })
          .pipe(Effect.map(({ materialId }) => materialId));
      const [resume, secondResume, evidence, secondEvidence] = yield* Effect.all([
        stage("resume-one.txt"),
        stage("resume-two.txt"),
        stage("evidence-one.txt"),
        stage("evidence-two.txt"),
      ]);
      const materialIds = [resume, secondResume, evidence, secondEvidence];
      const original = {
        requestId: "multi-file-original",
        input: { ...input, resume, evidence },
        materialIds,
        fieldMaterialIds: { resume: [resume, secondResume], evidence: [evidence, secondEvidence] },
      };
      const response = yield* server.request(original);
      const body: unknown = yield* Effect.promise(() => response.json());
      expect(response.status, JSON.stringify(body)).toBe(200);
      const first = receipt(body);
      const ended = yield* server.workflows.waitFor(
        first.runId,
        (run) => run.status !== "running" && run.status !== "waiting",
      );
      expect(ended.status).toBe("completed");
      yield* server.dispatch.recover();
      const pinned = yield* server.store.get(first.taskId);
      expect(pinned).toMatchObject({
        status: "completed",
        snapshot: { fieldMaterialIds: original.fieldMaterialIds },
      });

      const legacy = yield* server.request({
        requestId: "legacy-file-input",
        input: original.input,
        materialIds,
      });
      expect(legacy.status).toBe(200);
      const oldTask = receipt(yield* Effect.promise(() => legacy.json()));
      expect((yield* server.store.get(oldTask.taskId)).snapshot.fieldMaterialIds).toBeUndefined();
      const oldSource = yield* server.source(oldTask.taskId);
      expect(yield* Effect.promise(() => oldSource.json())).toMatchObject({
        fieldMaterialIds: { resume: [resume], evidence: [evidence] },
      });

      const revised = yield* Effect.promise(() => fixture.author.startRevision("workflow", 1));
      const version = yield* Effect.promise(() =>
        fixture.author.confirmDraft("workflow", revised.revision, {
          ...revised,
          inputFields: revised.inputFields.filter(({ key }) => key !== "evidence"),
        }),
      );
      expect(version).toMatchObject({ ok: true, value: { versionNumber: 2 } });
      const history = yield* server.source(first.taskId);
      expect(yield* Effect.promise(() => history.json())).toMatchObject({
        fields: { resume, evidence },
        fieldMaterialIds: original.fieldMaterialIds,
      });
      const foreign = yield* server.source(first.taskId, fixture.otherActor.token);
      expect(yield* Effect.promise(() => foreign.json())).toEqual({
        fields: {},
        fieldMaterialIds: {},
        materials: [],
      });
      const foreignProject = fixture.base.replace("/projects/project/", "/projects/other/");
      expect(
        (yield* server.source(first.taskId, fixture.session.token, foreignProject)).status,
      ).toBe(404);

      const secondVersion = fixture.base.replace("/versions/1/", "/versions/2/");
      const reuse = { taskId: first.taskId, materialIds: original.fieldMaterialIds.resume };
      const additionalResume = yield* stage("additional-resume.txt");
      const command = {
        requestId: "keep-only",
        input: { ...input, resume: additionalResume },
        materialIds: [additionalResume],
        reuse,
        fieldMaterialIds: { resume: [additionalResume, ...reuse.materialIds] },
      };
      for (const refused of [
        { ...command, reuse: { ...reuse, materialIds: [...reuse.materialIds, secondEvidence] } },
        {
          ...command,
          reuse: { ...reuse, taskId: oldTask.taskId },
        },
        { ...command, fieldMaterialIds: { position: [additionalResume, ...reuse.materialIds] } },
        { ...command, fieldMaterialIds: { resume: [additionalResume, secondResume] } },
      ]) {
        expect((yield* server.request(refused, fixture.session.token, secondVersion)).status).toBe(
          422,
        );
      }
      expect((yield* server.request(command, fixture.otherActor.token, secondVersion)).status).toBe(
        422,
      );
      const accepted = yield* server.request(command, fixture.session.token, secondVersion);
      expect(accepted.status).toBe(200);
      const result = receipt(yield* Effect.promise(() => accepted.json()));
      expect(yield* server.store.get(result.taskId)).toMatchObject({
        workflowVersionId: "workflow/v2",
        materialIds: command.fieldMaterialIds.resume,
        snapshot: { fieldMaterialIds: command.fieldMaterialIds },
      });
      const retry = yield* server.request(command, fixture.session.token, secondVersion);
      expect(retry.status).toBe(200);
      expect(yield* Effect.promise(() => retry.json())).toEqual(result);
      expect(
        (yield* server.request(
          { ...command, fieldMaterialIds: { resume: [additionalResume, secondResume, resume] } },
          fixture.session.token,
          secondVersion,
        )).status,
      ).toBe(409);
      expect(yield* server.store.get(first.taskId)).toEqual(pinned);
      expect(yield* server.workflows.list()).toHaveLength(3);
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
      const source = yield* server.source(result.taskId);
      expect(source.status).toBe(200);
      expect(yield* Effect.promise(() => source.json())).toEqual({
        fields: {},
        fieldMaterialIds: {},
        materials: [{ materialId: own.materialId, name: "resume.txt" }],
      });
      expect((yield* server.source(result.taskId, fixture.settingsOnly.token)).status).toBe(403);
      const otherSource = yield* server.source(result.taskId, fixture.otherActor.token);
      expect(yield* Effect.promise(() => otherSource.json())).toEqual({
        fields: {},
        fieldMaterialIds: {},
        materials: [],
      });
      expect(
        (yield* server.source(
          result.taskId,
          fixture.session.token,
          fixture.base.replace("/workflows/workflow/", "/workflows/foreign/"),
        )).status,
      ).toBe(404);
      const fresh = yield* server.submit("fresh-history-dispatch");
      expect((yield* server.store.get(fresh.taskId)).materialIds ?? []).toEqual([]);
      const reuse = { taskId: result.taskId, materialIds: [own.materialId] };
      const command = { requestId: "reuse-history", input, reuse };
      expect((yield* server.request(command, fixture.otherActor.token)).status).toBe(422);
      expect(
        (yield* server.request({
          ...command,
          reuse: { ...reuse, materialIds: [foreignProject.materialId] },
        })).status,
      ).toBe(422);
      const selected = yield* server.request(command);
      expect(selected.status).toBe(200);
      const redispatched = receipt(yield* Effect.promise(() => selected.json()));
      expect(redispatched.taskId).not.toBe(result.taskId);
      expect((yield* server.store.get(redispatched.taskId)).materialIds).toEqual([own.materialId]);
      yield* server.files.remove({
        projectId: "project",
        actor: { kind: "workbench-admin", userId: "actual-admin" },
        materialId: own.materialId,
      });
      expect((yield* server.request({ ...command, requestId: "revoked-history" })).status).toBe(
        422,
      );
      const retry = yield* server.request(command, fixture.anotherSession.token);
      expect(retry.status).toBe(200);
      expect(yield* Effect.promise(() => retry.json())).toEqual(redispatched);
      expect(yield* server.workflows.list()).toHaveLength(3);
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
