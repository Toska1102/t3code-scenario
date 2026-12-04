import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import { makeCodexTextGeneration } from "../textGeneration/CodexTextGeneration.ts";
import { ProjectOperationError } from "../project/ProjectService.ts";
import * as RoleChatRoutes from "./roleChatRoutes.ts";
import * as OrganizationRoutes from "./organization.ts";
import * as Organization from "./OrganizationService.ts";
import { roleMemoryPath } from "@t3tools/contracts/workbenchOrganization";
import * as RoleChat from "./WorkbenchRoleChat.ts";
import * as DispatchStore from "./WorkbenchDispatchStore.ts";
import { KeyValues, layerKeyValues } from "../workflows/stepServices.ts";
import * as WorkflowStore from "../workflows/WorkflowStore.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as WorkbenchFiles from "./files/bootstrap.ts";
import * as FileRoutes from "./files/http.ts";
import {
  CodexSettings,
  EnvironmentHttpApi,
  MessageId,
  OrchestrationV2ProjectedTurnItem,
  ProjectId,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TextGenerationError,
  WorkbenchGoalSnapshot,
  WorkbenchProjectChat,
  type TaskDetailHistoryPage,
} from "@t3tools/contracts";
import { vi } from "vite-plus/test";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as SqlClient from "effect/sql/SqlClient";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as AuthHttp from "../auth/http.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { ProviderInstanceRegistry } from "../provider/ProviderInstanceRegistry.ts";
import * as Schema from "effect/Schema";
import * as DateTime from "effect/DateTime";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type { WorkbenchTaskReviewState } from "@t3tools/workbench-core/tasks/workbenchReviewMemoryStore";
import { WorkflowAgentError, WorkflowAgents } from "../workflows/WorkflowAgents.ts";
import * as WorkbenchBootstrap from "./bootstrap.ts";
import { layerSchema } from "@t3tools/workbench-adapters/sqlite/schema";
import { GoalProject, goalNativeProjectId } from "./goalProjectLocation.ts";
import * as GoalStepDetails from "./GoalStepDetails.ts";
import * as GoalStepRoutes from "./goalStepRoutes.ts";
import * as TaskDetailThreads from "./TaskDetailThreads.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as Goals from "./WorkbenchGoals.ts";
import * as GoalExecution from "./WorkbenchGoalExecution.ts";
import * as WorkflowEngine from "../workflows/WorkflowEngine.ts";
import * as Workflows from "../workflows/Workflows.ts";
import * as WorkflowForge from "../workflows/WorkflowForge.ts";
import { makeWorkbenchGoalExecutor, guardGoalStarts } from "../workflows/workbenchGoalExecutor.ts";
import * as GoalStore from "./workbenchGoalLayers.ts";
import { openGoalStore } from "@t3tools/workbench-adapters/sqlite-goals";
import * as GoalRoutes from "./goals.ts";
import * as ReviewRoutes from "./reviewRoutes.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as T3AgentDeltaFile from "./t3AgentDeltaFile.ts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { layerWorkbenchAgentConnections } from "./workbenchAgentConnections.ts";
import { sqliteEffect } from "./workbenchSqlite.ts";

const decodeGoal = Schema.decodeUnknownSync(WorkbenchGoalSnapshot);
const decodeCodexSettings = Schema.decodeSync(CodexSettings);
const codexFixtureEnv = { PATH: process.env.PATH };
const credential = "goal-integration-test-credential";
class AuthTestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.auth) {}
const config = Layer.effect(
  ServerConfig.ServerConfig,
  Effect.gen(function* () {
    const current = yield* ServerConfig.ServerConfig;
    return {
      ...current,
      mode: "web",
      devUrl: new URL("http://127.0.0.1:5173"),
      devAuthToken: Redacted.make(credential),
    } satisfies ServerConfig.ServerConfig["Service"];
  }),
).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-goal-http-" })));

const goalReviewerId = "assigned-reviewer";
const explicitReview = { ownerNodeId: `leaf-${"x".repeat(200)}`, ruleId: "" };

const fixtures = (review: boolean, roleChat: boolean) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO workbench_teams VALUES ('team-1','team-request','Team','','','','admin','admin')`;
      yield* sql`INSERT INTO workbench_projects VALUES ('project-1','project-request','team-1','Project','/tmp/goal-http','','','admin','admin')`;
      yield* sql`INSERT INTO workbench_projects VALUES ('project-2','project-request-2','team-1','Later project','/tmp/goal-http','','','admin','admin')`;
      yield* sql`INSERT INTO workbench_teams VALUES ('team-2','team-request-2','Other team','','','','admin','admin')`;
      yield* sql`INSERT INTO workbench_projects VALUES ('project-3','project-request-3','team-2','Other team project','/tmp/goal-http','','','admin','admin')`;
      yield* sql`CREATE TABLE workbench_organization_revisions (team_id TEXT, revision INTEGER, snapshot TEXT, saved_by TEXT, PRIMARY KEY(team_id, revision))`;
      const role = (id: string, parentIds: string[]) => ({
        id,
        parentIds,
        name: id,
        type: "role",
        responsibility: id,
        assignee: { kind: "agent", instanceId: "instance-1" },
        prompt: "",
        tools: null,
        tokenLimit: null,
        models: ["model-1"],
        reviewRules: [],
      });
      const snapshot = JSON.stringify({
        team: { name: "Team", description: "" },
        organization: {
          rootNodeId: "root",
          nodes: [
            role("root", []),
            {
              ...role(review ? explicitReview.ownerNodeId : "leaf", ["root"]),
              name: "leaf",
              reviewRules: review
                ? ["sources", explicitReview.ruleId].map((id) => ({
                    id,
                    taskType: id === "sources" ? "research" : "acceptance",
                    reviewerNodeId: "human",
                    required: true,
                  }))
                : [],
            },
            {
              ...role("independent", ["root"]),
              ...(roleChat &&
                !review && {
                  models: ["role-answer-model"],
                  prompt: "Independent role instructions",
                  tools: [],
                }),
            },
            ...(roleChat
              ? [
                  { ...role("offline", ["root"]), models: ["unavailable-model"] },
                  { ...role("limited-tools", ["root"]), tools: ["read"] },
                  { ...role("limited-tokens", ["root"]), tokenLimit: 4000 },
                ]
              : []),
            {
              ...role("human", ["root"]),
              assignee: { kind: "person", personId: goalReviewerId },
            },
          ],
        },
      });
      yield* sql`INSERT INTO workbench_organization_revisions VALUES ('team-1',1,${snapshot},'admin')`;
      yield* sql`INSERT INTO workbench_organization_revisions VALUES ('team-2',1,${snapshot},'admin')`;
    }),
  );

const historicalManualTask = Layer.effectDiscard(
  Effect.gen(function* () {
    const store = yield* WorkflowStore.WorkflowStore;
    const keys = yield* KeyValues;
    const taskId = "historical-manual";
    const runId = "historical-run";
    const workflow = "workbench-executor";
    const at = "2025-12-01T00:00:00Z";
    yield* store.runStarted({
      runId,
      workflow,
      version: 1,
      engineTag: "test",
      idempotencyKey: taskId,
      input: {},
    });
    yield* store.stepStarted(runId, "step/draft", "agent");
    yield* store.stepEnded(runId, "step/draft", "failed", "Source missing");
    yield* store.stepStarted(runId, "step/draft/attempt/2", "agent");
    yield* store.stepEnded(runId, "step/draft/attempt/2", "completed", null);
    yield* store.stepResult(runId, "step/draft/attempt/2", "Verified the archived source");
    yield* store.runEnded(runId, "completed", null, {});
    yield* keys.set(
      `workbench/task/${taskId}`,
      JSON.stringify({
        taskId,
        runId,
        status: "completed",
        projectId: "project-1",
        teamId: "team-1",
        dispatchKey: taskId,
        workflowVersionId: "historical@1",
        executorName: workflow,
        executorVersion: 1,
        input: { title: "Historical research" },
        createdAt: at,
        updatedAt: at,
        snapshot: {
          projectId: "project-1",
          teamId: "team-1",
          workflowVersionId: "historical@1",
          steps: [
            {
              id: "draft",
              name: "Draft",
              agentInstanceId: "instance-1",
              model: "model-1",
              brief: "Research",
            },
          ],
        },
      }),
    );
  }),
).pipe(Layer.provide(WorkflowStore.layer), Layer.provide(layerKeyValues));

const decodeTurnItem = Schema.decodeSync(OrchestrationV2ProjectedTurnItem);
const withServer = <Value>(
  test: (
    handler: (request: Request) => Promise<Response>,
    calls: string[],
    awaitIdle: (taskId: string) => Effect.Effect<void>,
    store: () => ReturnType<typeof openGoalStore>,
    beforeNextActivityRead: (callback: () => void) => void,
    reviewerToken: () => string,
    roleChat: () => RoleChat.WorkbenchRoleChat["Service"],
  ) => Promise<Value> | Effect.Effect<Value>,
  options: {
    question?: boolean;
    roleChat?: boolean;
    historicalManualTask?: boolean;
    textGeneration?: ProviderInstance["textGeneration"];
    memoryOutput?: (prompt: string) => Schema.Json;
    onMemoryResult?: (prompt: string) => Effect.Effect<void>;
    memoryStarts?: { cwd: string; model: string }[];
    taskPrompts?: { stage: string; prompt: string }[];
    roleAnswer?: (prompt: string) => string | { answer: string; action?: Schema.Json };
    goalOutput?: (stage: string, prompt: string) => Schema.Json | undefined;
    beforeRoleResult?: Effect.Effect<void>;
    beforePlanResult?: Effect.Effect<void>;
    workflowQuestions?: string[];
    failRoleAnswer?: boolean;
    roleStarts?: { model: string; prompt: string }[];
    failFollowup?: boolean;
    failLeaf?: boolean;
    beforeLeafResult?: (starts: number) => Effect.Effect<void, WorkflowAgentError>;
    interrupt?: (
      target: Parameters<WorkflowAgents["Service"]["interrupt"]>[0],
    ) => ReturnType<WorkflowAgents["Service"]["interrupt"]>;
    beforeStart?: (input: { stage: string; key: string; prompt: string }) => Effect.Effect<void>;
    beforeStepResult?: (stage: string) => Effect.Effect<void, WorkflowAgentError>;
    failIndependent?: boolean;
    failDeliveryNotice?: boolean;
    failBlockerNotice?: boolean;
    agentRequests?: Map<string, string>;
    beforeProactiveResult?: Effect.Effect<string>;
    beforeAdjustmentResult?: Effect.Effect<void>;
    adjustmentOutput?: (prompt: string) => Schema.Json;
    synthesisOutput?: (starts: number) => string;
    dbPath?: string;
    reopen?: boolean;
    review?: boolean;
    /** A real downstream consumer of `leaf`, so a return has a chain to propagate. */
    downstream?: boolean;
    existingProjectId?: string;
    historyPages?: boolean;
    foreignHistoryProject?: boolean;
    resolve?: GoalProject["Service"]["resolve"];
    prepareDatabase?: (database: Parameters<typeof openGoalStore>[0]) => void;
  } = {},
) => {
  const calls: string[] = [];
  let goals: Goals.WorkbenchGoals["Service"];
  let roleChat: RoleChat.WorkbenchRoleChat["Service"];
  let persisted: ReturnType<typeof openGoalStore>;
  let reviewerToken: string;
  const requests = options.agentRequests ?? new Map<string, string>();
  const goalOutputs = new Map<string, Schema.Json | undefined>();
  let beforeActivityRead: (() => void) | undefined;
  const adjustmentPrompts = new Map<string, string>();
  const agents = Layer.succeed(
    WorkflowAgents,
    WorkflowAgents.of({
      start: (input) =>
        (
          options.beforeStart?.({
            stage: input.origin.step,
            key: input.key,
            prompt: input.prompt,
          }) ?? Effect.void
        ).pipe(
          Effect.map(() => {
            calls.push(input.origin.step);
            if (input.origin.step === "role-question") options.workflowQuestions?.push(input.key);
            if (input.origin.step === "adjustment") adjustmentPrompts.set(input.key, input.prompt);
            if (options.goalOutput)
              goalOutputs.set(input.key, options.goalOutput(input.origin.step, input.prompt));
            options.taskPrompts?.push({ stage: input.origin.step, prompt: input.prompt });
            requests.set(
              input.key,
              input.origin.step === "proactive" && input.prompt.includes("is blocked")
                ? "proactive-blocker"
                : input.origin.step === "proactive" &&
                    input.prompt.includes("formal result could not be saved")
                  ? "proactive-delivery"
                  : input.origin.step,
            );
            return { threadId: input.thread ?? `thread-${input.origin.step}`, turnId: input.key };
          }),
        ),
      result: Effect.fnUntraced(function* (turn) {
        const stage = requests.get(turn.turnId);
        if (stage && options.beforeStepResult) yield* options.beforeStepResult(stage);
        if (stage === "plan" && options.beforePlanResult) yield* options.beforePlanResult;
        if (requests.get(turn.turnId) === "leaf" && options.beforeLeafResult)
          yield* options.beforeLeafResult(calls.filter((stage) => stage === "leaf").length);
        if (requests.get(turn.turnId) === "adjustment") {
          if (options.beforeAdjustmentResult)
            return yield* options.beforeAdjustmentResult.pipe(Effect.andThen(Effect.never));
          return {
            ending: "completed" as const,
            detail: "",
            reply: "",
            output: options.adjustmentOutput?.(adjustmentPrompts.get(turn.turnId)!) ?? {
              decision: "confirm",
              message: "Redo the independent research.",
            },
          };
        }
        return yield* requests.get(turn.turnId) === "proactive-blocker" &&
        options.beforeProactiveResult
          ? options.beforeProactiveResult.pipe(
              Effect.map((output) => ({
                ending: "completed" as const,
                detail: "",
                reply: "",
                output,
              })),
            )
          : (options.failFollowup && requests.get(turn.turnId) === "message") ||
              (options.failDeliveryNotice && requests.get(turn.turnId) === "proactive-delivery") ||
              (options.failBlockerNotice && requests.get(turn.turnId) === "proactive-blocker")
            ? Effect.fail(new WorkflowAgentError({ reason: "Root provider unavailable" }))
            : (options.failLeaf && requests.get(turn.turnId) === "leaf") ||
                (options.failIndependent && requests.get(turn.turnId) === "independent")
              ? Effect.fail(new WorkflowAgentError({ reason: "Leaf provider unavailable" }))
              : Effect.succeed({
                  ending: "completed" as const,
                  detail: "",
                  reply: "",
                  output:
                    goalOutputs.get(turn.turnId) ??
                    (requests.get(turn.turnId) === "plan"
                      ? options.question && calls.filter((stage) => stage === "plan").length === 1
                        ? { message: "Which region?", needsInput: true, steps: [] }
                        : {
                            message: "Delegate",
                            needsInput: false,
                            steps: [
                              {
                                id: "leaf",
                                nodeId: options.review ? explicitReview.ownerNodeId : "leaf",
                                input: "Research",
                                dependsOn: [],
                                expectedOutput: "Evidence",
                                taskType: "research",
                                ...(options.review &&
                                  calls.filter((stage) => stage === "plan").length > 1 && {
                                    reviewRules: [explicitReview],
                                  }),
                              },
                              ...(options.review
                                ? [
                                    {
                                      id: "independent",
                                      nodeId: "independent",
                                      input: "Separate research",
                                      dependsOn: [],
                                      expectedOutput: "Independent evidence",
                                      taskType: "other",
                                    },
                                    ...(options.downstream
                                      ? [
                                          {
                                            id: "consumer",
                                            nodeId: "independent",
                                            input: "Summarize the leaf evidence",
                                            dependsOn: ["leaf"],
                                            expectedOutput: "Summary",
                                            taskType: "other",
                                          },
                                        ]
                                      : []),
                                  ]
                                : []),
                            ],
                          }
                      : requests.get(turn.turnId) === "consumer"
                        ? { needsInput: false, text: "Consumer summary" }
                        : requests.get(turn.turnId) === "leaf"
                          ? {
                              needsInput: false,
                              text: options.downstream
                                ? `Internal leaf evidence (attempt ${
                                    calls.filter((stage) => stage === "leaf").length
                                  })`
                                : "Internal leaf evidence",
                            }
                          : requests.get(turn.turnId) === "independent"
                            ? { needsInput: false, text: "Independent evidence" }
                            : requests.get(turn.turnId) === "proactive"
                              ? "Please review the current output."
                              : requests.get(turn.turnId) === "proactive-blocker"
                                ? "The research branch is blocked. Reconnect its provider to retry."
                                : requests.get(turn.turnId) === "proactive-delivery"
                                  ? "The report is ready but could not be saved. Retry saving it."
                                  : (options.synthesisOutput?.(
                                      calls.filter((stage) => stage === "synthesis").length,
                                    ) ?? "Formal team report")),
                });
      }),
      interrupt: options.interrupt ?? (() => Effect.succeed("ended" as const)),
    }),
  );
  const providers = Layer.mock(ProviderRegistry)({
    getProviders: Effect.succeed([
      {
        instanceId: "instance-1",
        driver: "codex",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        status: "ready",
        availability: "available",
        models: [
          { slug: "model-1", name: "Model 1", isDefault: true },
          ...(options.roleChat
            ? [{ slug: "role-answer-model", name: "Role Answer Model", isDefault: true }]
            : []),
        ],
      } as never,
    ]),
  });
  const questionProvider = Layer.mock(ProviderInstanceRegistry)({
    getInstance: (instanceId) =>
      instanceId !== "instance-1"
        ? Effect.undefined
        : Effect.gen(function* () {
            const registry = yield* ProviderRegistry;
            const [snapshot] = yield* registry.getProviders;
            return {
              snapshot: { getSnapshot: Effect.succeed(snapshot!) } as ProviderInstance["snapshot"],
              textGeneration:
                options.textGeneration ??
                ({
                  supportsToolFreeRoleOperations: true,
                  generateRoleMemory: ({ cwd, modelSelection, prompt, outputSchema }) =>
                    Effect.gen(function* () {
                      options.memoryStarts?.push({ cwd, model: modelSelection.model });
                      yield* options.onMemoryResult?.(prompt) ?? Effect.void;
                      return yield* Schema.decodeEffect(outputSchema)({
                        operation: options.memoryOutput
                          ? options.memoryOutput(prompt)
                          : { kind: "skip" },
                      }).pipe(
                        Effect.mapError(
                          (cause) =>
                            new TextGenerationError({
                              operation: "generateRoleMemory",
                              detail: "Invalid role memory output",
                              cause,
                            }),
                        ),
                      );
                    }),
                  answerProjectQuestion: ({ modelSelection, prompt }) =>
                    Effect.gen(function* () {
                      calls.push("role-question");
                      options.roleStarts?.push({ model: modelSelection.model, prompt });
                      if (options.beforeRoleResult) {
                        yield* options.beforeRoleResult;
                        return yield* Effect.never;
                      }
                      if (options.failRoleAnswer)
                        return yield* new TextGenerationError({
                          operation: "answerProjectQuestion",
                          detail: "Provider disconnected",
                        });
                      const answer = options.roleAnswer?.(prompt) ?? "I verified the sources.";
                      return typeof answer === "string" ? { answer } : answer;
                    }),
                } satisfies Pick<
                  ProviderInstance["textGeneration"],
                  "answerProjectQuestion" | "supportsToolFreeRoleOperations" | "generateRoleMemory"
                >),
            } as ProviderInstance;
          }).pipe(Effect.provide(providers)),
  });
  const goalProjects = Layer.effect(
    GoalProject,
    Effect.map(ServerConfig.ServerConfig, ({ stateDir }) => ({
      resolve:
        options.resolve ??
        ((projectId: string, directory: string | null) =>
          Effect.succeed(
            ProjectId.make(
              options.existingProjectId ?? goalNativeProjectId(stateDir, projectId, directory),
            ),
          )),
      find: (projectId: string, directory: string | null) => {
        expect(directory).toBe("/tmp/goal-http");
        return Effect.succeed(
          ProjectId.make(
            options.existingProjectId ?? goalNativeProjectId(stateDir, projectId, directory),
          ),
        );
      },
    })),
  );
  const executionLayer = GoalExecution.layer.pipe(
    Layer.provide(GoalStore.layerPersistence),
    Layer.provide(WorkbenchFiles.layerService),
    Layer.provide(goalProjects),
    Layer.provide(GoalStore.layerDatabase),
    Layer.provide(agents),
    Layer.provide(providers),
    Layer.provide(
      Layer.unwrap(
        Effect.map(ServerConfig.ServerConfig, (config) => T3AgentDeltaFile.layer(config.stateDir)),
      ),
    ),
  );
  const runtime = Layer.unwrap(
    Effect.map(GoalExecution.GoalExecution, (execution) =>
      Layer.effect(
        Workflows.Workflows,
        Effect.map(Workflows.Workflows, (service) => guardGoalStarts(service, execution)),
      ).pipe(Layer.provide(WorkflowEngine.layer([makeWorkbenchGoalExecutor(execution)]))),
    ),
  ).pipe(
    Layer.provideMerge(executionLayer),
    Layer.provide(agents),
    Layer.provide(Layer.succeed(WorkflowForge.WorkflowForge, WorkflowForge.unavailable)),
  );
  const goalLayer = Goals.layer.pipe(Layer.provideMerge(runtime));
  const auth = EnvironmentAuth.layer.pipe(
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(ServerEnvironment.layerIdentity),
  );
  const routes = Layer.mergeAll(
    GoalStepRoutes.layer.pipe(
      Layer.provide(
        Layer.unwrap(
          Effect.map(GoalStore.GoalDatabase, ({ database }) => {
            persisted = openGoalStore(database);
            options.prepareDatabase?.(database);
            database.exec("PRAGMA busy_timeout = 0");
            return GoalStepDetails.layer;
          }),
        ),
      ),
      Layer.provide(GoalStore.layerDatabase),
      Layer.provide(TaskDetailThreads.layer),
      Layer.provide(goalProjects),
      Layer.provide(Layer.mock(PeerMcpClient.PeerMcpClient)({})),
      Layer.provide(
        Layer.unwrap(
          Effect.map(ServerConfig.ServerConfig, ({ stateDir }) => {
            const shell = (threadId: ThreadId) => ({
              ...liveThreadShell(threadId),
              projectId: ProjectId.make(
                options.foreignHistoryProject
                  ? "foreign-project"
                  : (options.existingProjectId ??
                      goalNativeProjectId(stateDir, "project-1", "/tmp/goal-http")),
              ),
            });
            const at = DateTime.makeUnsafe("2026-11-29T00:00:00Z");
            return Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadShell: (threadId) => Effect.succeed(shell(threadId)),
              getTimelinePage: (threadId, page) => {
                const position = (page.afterPosition ?? -1) + 1;
                return Effect.succeed({
                  items: [
                    decodeTurnItem({
                      position,
                      visibility: "local",
                      sourceThreadId: threadId,
                      sourceItemId: `item-${position}`,
                      item: {
                        id: `item-${position}`,
                        threadId,
                        runId: null,
                        nodeId: null,
                        providerThreadId: null,
                        providerTurnId: null,
                        nativeItemRef: null,
                        parentItemId: null,
                        ordinal: 0,
                        status: "completed",
                        title: null,
                        startedAt: null,
                        completedAt: null,
                        updatedAt: at,
                        type: "assistant_message",
                        messageId: `message-${position}`,
                        text: "Internal leaf evidence",
                        streaming: false,
                      },
                    }),
                  ],
                  hasMore: options.historyPages === true && position === 0,
                  hasEarlier: false,
                  totalItems: options.historyPages ? 2 : 1,
                });
              },
              getProjectThreadRecords: ({ threadId }, _fields, filter) =>
                Effect.sync(() => {
                  if (filter?.runIds?.length && beforeActivityRead) {
                    const callback = beforeActivityRead;
                    beforeActivityRead = undefined;
                    callback();
                  }
                  return {
                    ...idleThreadProjection(shell(threadId)),
                    messages: [
                      {
                        id: filter?.messageIds?.[0] ?? MessageId.make("missing"),
                        threadId,
                        runId: null,
                        nodeId: null,
                        role: "assistant" as const,
                        text: threadId === "thread-leaf" ? "Internal leaf evidence" : threadId,
                        attachments: [],
                        streaming: false,
                        createdBy: "agent" as const,
                        creationSource: "web" as const,
                        createdAt: at,
                        updatedAt: at,
                      },
                    ],
                  };
                }),
              streamDomainEvents: Stream.empty,
            });
          }),
        ),
      ),
    ),
    WorkbenchBootstrap.layer,
    FileRoutes.layer.pipe(Layer.provide(WorkbenchFiles.layerService)),
    Layer.mergeAll(
      Layer.unwrap(
        Effect.map(Goals.WorkbenchGoals, (service) => {
          goals = service;
          return GoalRoutes.layer.pipe(
            HttpRouter.provideRequest(Layer.succeed(Goals.WorkbenchGoals, service)),
          );
        }),
      ),
      ReviewRoutes.layer,
    ).pipe(Layer.provide(goalLayer)),
    ...(options.roleChat
      ? [
          OrganizationRoutes.layer.pipe(Layer.provide(Organization.layer)),
          Layer.unwrap(
            Effect.map(RoleChat.WorkbenchRoleChat, (service) => {
              roleChat = service;
              return RoleChatRoutes.layer;
            }),
          ).pipe(
            Layer.provide(RoleChat.layer),
            Layer.provide(WorkflowStore.layer),
            Layer.provide(DispatchStore.layer),
            Layer.provide(layerKeyValues),
            Layer.provide(goalProjects),
            Layer.provide(GoalStore.layerPersistence),
            Layer.provide(GoalStore.layerDatabase),
            Layer.provide(questionProvider),
            Layer.provide(providers),
            Layer.provide(agents),
            Layer.provide(goalLayer),
            Layer.provide(
              Layer.unwrap(
                Effect.map(ServerConfig.ServerConfig, (config) =>
                  T3AgentDeltaFile.layer(config.stateDir),
                ),
              ),
            ),
          ),
        ]
      : []),
    layerWorkbenchAgentConnections.pipe(
      Layer.provide(providers),
      Layer.provide(
        Layer.succeed(SecretResolver.SecretResolver, {
          read: () => Effect.succeed([]),
          invalidate: () => Effect.void,
          label: () => Effect.succeed("Test"),
        }),
      ),
    ),
    ...(options.review
      ? [
          Layer.effectDiscard(
            Effect.gen(function* () {
              const auth = yield* EnvironmentAuth.EnvironmentAuth;
              const issued = yield* auth
                .issueSession({ subject: goalReviewerId })
                .pipe(Effect.orDie);
              reviewerToken = issued.token;
            }),
          ),
        ]
      : []),
    HttpApiBuilder.layer(AuthTestApi).pipe(
      Layer.provide(AuthHttp.layer),
      Layer.provide(AuthHttp.layerAuthenticatedAuth),
    ),
  ).pipe(
    Layer.provide(
      ServerSettings.layerTest({
        providerInstances: {
          [ProviderInstanceId.make("instance-1")]: { driver: ProviderDriverKind.make("codex") },
        },
      }),
    ),
    Layer.provideMerge(auth),
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provide(
      options.reopen
        ? Layer.empty
        : fixtures(options.review ?? false, options.roleChat ?? false).pipe(
            Layer.provide(layerSchema),
          ),
    ),
    Layer.provide(options.historicalManualTask ? historicalManualTask : Layer.empty),
    Layer.provideMerge(SqlitePersistence.layerConfig),
    Layer.provide(
      options.dbPath
        ? Layer.effect(
            ServerConfig.ServerConfig,
            Effect.map(ServerConfig.ServerConfig, (current) => ({
              ...current,
              dbPath: options.dbPath!,
            })),
          ).pipe(Layer.provide(config))
        : config,
    ),
    Layer.provide(HttpPlatform.layer.pipe(Layer.provideMerge(Etag.layerWeak))),
    HttpRouter.provideRequest(NodeCrypto.layer),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  return Effect.acquireUseRelease(
    Effect.sync(() => HttpRouter.toWebHandler(routes, { disableLogger: true })),
    ({ handler }) =>
      Effect.suspend(() => {
        const result = test(
          handler,
          calls,
          (taskId) => goals.awaitIdle(taskId),
          () => persisted,
          (callback) => {
            beforeActivityRead = callback;
          },
          () => reviewerToken,
          () => roleChat,
        );
        return Effect.isEffect(result) ? result : Effect.promise(() => result);
      }),
    ({ dispose }) => Effect.promise(dispose),
  );
};
const send = (
  handler: (request: Request) => Promise<Response>,
  method: string,
  path: string,
  cookie = "",
  body?: unknown,
) =>
  handler(
    new Request(`http://127.0.0.1${path}`, {
      method,
      headers: { cookie, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
const signIn = async (handler: (request: Request) => Promise<Response>, token = credential) => {
  const response = await send(handler, "POST", "/api/auth/browser-session", "", {
    credential: token,
  });
  expect(response.status).toBe(200);
  return response.headers.getSetCookie()[0]!.split(";", 1)[0]!;
};
async function advanceLeafAttempt(
  store: ReturnType<typeof openGoalStore>,
  taskId: string,
  stepId = "leaf",
) {
  await expect
    .poll(() => {
      try {
        store.mutate(taskId, (goal) => {
          goal.steps.find((step) => step.id === stepId)!.attempt = 2;
        });
        return true;
      } catch (error) {
        if (error instanceof Error && error.message === "database is locked") return false;
        throw error;
      }
    })
    .toBe(true);
}

const path = "/api/workbench/projects/project-1/goals";
const chatPath = "/api/workbench/projects/project-1/chat";
const decodeChat = Schema.decodeUnknownSync(WorkbenchProjectChat);
async function readProjectChat(handler: (request: Request) => Promise<Response>, cookie: string) {
  const response = await send(handler, "GET", chatPath, cookie);
  if (!response.ok)
    throw new Error(`chat read failed ${response.status}: ${await response.text()}`);
  expect(response.status).toBe(200);
  return decodeChat(await response.json()).messages;
}

it.effect("routes project chat questions to the selected executable AI role", () => {
  const workflowQuestions: string[] = [];
  const roleStarts: { model: string; prompt: string }[] = [];
  return withServer(
    (handler, calls, _idle, _store, _before, _token, roleChat) =>
      Effect.gen(function* () {
        const admin = yield* Effect.promise(() => signIn(handler));
        const unavailable = yield* roleChat()
          .submit("project-1", "admin", {
            kind: "question",
            requestId: "check-unavailable-tag",
            roleId: "limited-tokens",
            text: "What did you find?",
          })
          .pipe(
            Effect.as(false),
            Effect.catchTags({ RoleChatUnavailable: () => Effect.succeed(true) }),
            Effect.orDie,
          );
        expect(unavailable).toBe(true);
        yield* Effect.promise(async () => {
          const roles = await send(handler, "GET", `${chatPath}/roles`, admin);
          expect(roles.status).toBe(200);
          expect(await roles.json()).toEqual([
            { id: "root", name: "root" },
            { id: "leaf", name: "leaf" },
            { id: "independent", name: "independent" },
          ]);
          const input = {
            kind: "question",
            requestId: "ask-role",
            roleId: "independent",
            text: "What did you find?",
          };
          for (const roleId of ["human", "offline", "limited-tools", "limited-tokens"]) {
            const rejected = await send(handler, "POST", chatPath, admin, { ...input, roleId });
            expect(rejected.status).toBe(422);
            if (roleId === "offline")
              expect(await rejected.json()).toEqual({
                error: {
                  code: "not_executable",
                  message:
                    "The selected AI role is unavailable. Check its agent connection and model.",
                },
              });
          }
          const [first, duplicate] = await Promise.all([
            send(handler, "POST", chatPath, admin, input),
            send(handler, "POST", chatPath, admin, input),
          ]);
          expect(first.status).toBe(202);
          expect(duplicate.status).toBe(202);
          expect(await duplicate.json()).toEqual(await first.json());
          expect(
            (await send(handler, "POST", chatPath, admin, { ...input, roleId: "root" })).status,
          ).toBe(409);
        });
        yield* roleChat().awaitIdle;
        const messages = yield* Effect.promise(() => readProjectChat(handler, admin));
        expect(messages).toMatchObject([
          {
            kind: "role_question",
            text: "What did you find?",
            roleId: "independent",
            roleName: "independent",
          },
          {
            kind: "role_reply",
            text: "I verified the sources.",
            roleId: "independent",
            actorId: "independent",
            questionId: messages[0]!.id,
          },
        ]);
        expect(calls).toEqual(["role-question"]);
        expect(workflowQuestions).toEqual([]);
        expect(roleStarts).toEqual([
          {
            model: "role-answer-model",
            prompt: expect.stringContaining("Independent role instructions"),
          },
        ]);
        const followup = yield* Effect.promise(() =>
          send(handler, "POST", chatPath, admin, {
            kind: "question",
            requestId: "ask-role-followup",
            roleId: "independent",
            text: "Which ones?",
          }),
        );
        expect(followup.status).toBe(202);
        yield* roleChat().awaitIdle;
        const prompt = roleStarts.at(-1)?.prompt;
        expect(prompt).toContain("What did you find?");
        expect(prompt).toContain("I verified the sources.");
        expect(prompt?.match(/Which ones\?/g)).toHaveLength(1);
      }),
    { roleChat: true, roleStarts, workflowQuestions },
  );
});

it.effect("answers about a historical manual task using its persisted attempts", () => {
  const roleStarts: { model: string; prompt: string }[] = [];
  return withServer(
    (handler, _calls, _idle, _store, _before, _token, roleChat) =>
      Effect.gen(function* () {
        const admin = yield* Effect.promise(() => signIn(handler));
        const task = { taskId: "historical-manual", taskKind: "manual" };
        const { messageId } = yield* Effect.promise(async () => {
          const response = await send(handler, "POST", chatPath, admin, {
            kind: "question",
            requestId: "ask-about-history",
            roleId: "leaf",
            task,
            text: "What did the second attempt find?",
          });
          expect(response.status).toBe(202);
          return (await response.json()) as { messageId: string };
        });
        yield* roleChat().awaitIdle;
        expect(roleStarts[0]?.prompt).toContain("Historical research");
        expect(roleStarts[0]?.prompt).toContain("step/draft/attempt/2");
        expect(roleStarts[0]?.prompt).toContain("Verified the archived source");
        const messages = yield* Effect.promise(() => readProjectChat(handler, admin));
        expect(messages).toMatchObject([
          { id: messageId, kind: "role_question", ...task },
          { questionId: messageId, kind: "role_reply", ...task },
        ]);
      }),
    { roleChat: true, historicalManualTask: true, roleStarts },
  );
});

it.effect("shows a role answer failure in project chat", () =>
  withServer(
    (handler, _calls, _idle, _store, _before, _token, roleChat) =>
      Effect.gen(function* () {
        const admin = yield* Effect.promise(() => signIn(handler));
        const sent = yield* Effect.promise(() =>
          send(handler, "POST", chatPath, admin, {
            kind: "question",
            requestId: "failed-answer",
            roleId: "leaf",
            text: "Can you answer?",
          }),
        );
        expect(sent.status).toBe(202);
        yield* roleChat().awaitIdle;
        const messages = yield* Effect.promise(() => readProjectChat(handler, admin));
        expect(messages).toMatchObject([
          { kind: "role_question", roleId: "leaf" },
          { kind: "role_failed", roleId: "leaf", questionId: messages[0]!.id },
        ]);
      }),
    { roleChat: true, failRoleAnswer: true },
  ),
);

it.effect("settles an interrupted role question and preserves feedback", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "workbench-role-chat-" });
      const dbPath = `${directory}/state.sqlite`;
      const waiting = yield* Deferred.make<void>();
      const roleStarts: { model: string; prompt: string }[] = [];
      const question = {
        kind: "question",
        requestId: "pending-question",
        roleId: "leaf",
        text: "Where is the source?",
      };
      const { taskId, feedback, record, questionId } = yield* withServer(
        (handler, calls, awaitGoal, _store, _before, _token, roleChat) =>
          Effect.gen(function* () {
            const admin = yield* Effect.promise(() => signIn(handler));
            const task = yield* Effect.promise(async () => {
              const response = await send(handler, "POST", path, admin, {
                requestId: "feedback-task",
                goal: "Research source quality",
              });
              expect(response.status).toBe(200);
              return (await response.json()) as { taskId: string };
            });
            yield* awaitGoal(task.taskId);
            const feedback = {
              kind: "feedback",
              requestId: "feedback-1",
              roleId: "offline",
              task: { taskId: task.taskId },
              text: "Cite the original report.",
            };
            const { receipt, accepted } = yield* Effect.promise(async () => {
              const roster = await send(handler, "GET", `${chatPath}/roles?kind=feedback`, admin);
              expect(roster.status).toBe(200);
              expect(await roster.json()).toContainEqual({ id: "offline", name: "offline" });
              const invalid = await send(handler, "POST", chatPath, admin, {
                ...feedback,
                task: { taskId: "absent" },
              });
              expect(invalid.status).toBe(404);
              const submitted = await send(handler, "POST", chatPath, admin, feedback);
              expect(submitted.status).toBe(202);
              const receipt = (await submitted.json()) as { messageId: string };
              const accepted = await send(handler, "POST", chatPath, admin, {
                ...question,
                task: { taskId: task.taskId },
              });
              expect(accepted.status).toBe(202);
              return { receipt, accepted: (await accepted.json()) as { messageId: string } };
            });
            yield* Deferred.await(waiting);
            const beforeRestart = yield* Effect.promise(() => readProjectChat(handler, admin));
            expect(beforeRestart.filter((message) => "roleId" in message)).toMatchObject([
              { id: receipt.messageId, kind: "role_feedback", taskId: task.taskId },
              { id: accepted.messageId, kind: "role_question", taskId: task.taskId },
            ]);
            const records = yield* roleChat().feedback("project-1").pipe(Effect.orDie);
            expect(records).toMatchObject([
              {
                version: 1,
                id: receipt.messageId,
                roleId: "offline",
                teamId: "team-1",
                projectId: "project-1",
                actorId: expect.any(String),
                task: { taskId: task.taskId },
                text: feedback.text,
                createdAt: expect.any(String),
              },
            ]);
            expect(calls.filter((stage) => stage === "role-question")).toEqual(["role-question"]);
            expect(roleStarts[0]?.prompt).toContain("Research source quality");
            return {
              taskId: task.taskId,
              feedback,
              record: records[0]!,
              questionId: accepted.messageId,
            };
          }),
        {
          dbPath,
          roleChat: true,
          roleStarts,
          beforeRoleResult: Deferred.succeed(waiting, undefined).pipe(Effect.asVoid),
        },
      );
      yield* withServer(
        (handler, calls, _idle, _store, _before, _token, roleChat) =>
          Effect.gen(function* () {
            const admin = yield* Effect.promise(() => signIn(handler));
            yield* roleChat().awaitIdle;
            const messages = yield* Effect.promise(async () => {
              const repeated = await send(handler, "POST", chatPath, admin, feedback);
              expect(repeated.status).toBe(202);
              expect(await repeated.json()).toEqual({ messageId: record.id });
              const replay = await send(handler, "POST", chatPath, admin, {
                ...question,
                task: { taskId },
              });
              expect(replay.status).toBe(202);
              expect(await replay.json()).toEqual({ messageId: questionId });
              return readProjectChat(handler, admin);
            });
            expect(messages.filter((message) => "roleId" in message)).toMatchObject([
              { id: record.id, kind: "role_feedback", text: feedback.text, taskId },
              { id: questionId, kind: "role_question", text: question.text, taskId },
              {
                questionId,
                kind: "role_failed",
                text: expect.stringContaining("interrupted"),
                taskId,
              },
            ]);
            expect(yield* roleChat().feedback("project-1").pipe(Effect.orDie)).toEqual([record]);
            expect(calls).toEqual([]);
            const retry = yield* Effect.promise(() =>
              send(handler, "POST", chatPath, admin, {
                ...question,
                requestId: "retry-question",
              }),
            );
            expect(retry.status).toBe(202);
            yield* roleChat().awaitIdle;
            const afterRetry = yield* Effect.promise(() => readProjectChat(handler, admin));
            expect(afterRetry.at(-1)).toMatchObject({
              kind: "role_reply",
              text: "I verified the sources.",
            });
            expect(calls).toEqual(["role-question"]);
          }),
        { dbPath, reopen: true, roleChat: true, roleStarts },
      );
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("retries recorded feedback once and honors withdrawal and manual saves", () => {
  const privateSentence = "Cedar's confidential vendor price is 487,913 yuan.";
  let extractionAttempts = 0;
  return withServer(
    (handler, _calls, awaitGoal, _store, _before, _token, roleChat) =>
      Effect.gen(function* () {
        const admin = yield* Effect.promise(() => signIn(handler));
        const taskId = yield* Effect.promise(async () => {
          const response = await send(handler, "POST", path, admin, {
            requestId: "memory-source",
            goal: "Inspect confidential Project Cedar records",
          });
          expect(response.status).toBe(200);
          return ((await response.json()) as { taskId: string }).taskId;
        });
        yield* awaitGoal(taskId);
        const memoryPath = roleMemoryPath("team-1", "leaf");
        const privateSource = yield* Effect.promise(async () => {
          const response = await send(handler, "POST", chatPath, admin, {
            kind: "feedback",
            requestId: "memory-private-source",
            roleId: "leaf",
            task: { taskId },
            text: `For your review, here is a project detail. ${privateSentence}`,
          });
          expect(response.status).toBe(202);
          return (await response.json()) as { messageId: string };
        });
        yield* roleChat().awaitIdle;
        yield* Effect.promise(async () => {
          expect(await (await send(handler, "GET", memoryPath, admin)).json()).toEqual({
            current: null,
          });
          expect(await readProjectChat(handler, admin)).toContainEqual(
            expect.objectContaining({
              id: privateSource.messageId,
              text: expect.stringContaining(privateSentence),
            }),
          );
        });
        const feedback = {
          kind: "feedback",
          requestId: "memory-feedback",
          roleId: "leaf",
          task: { taskId },
          text: `For Cedar, cite the original report before citing a summary.\n${"\\".repeat(80_000)}\nEnd of the recorded feedback.`,
        };
        const submit = () => send(handler, "POST", chatPath, admin, feedback);
        const accepted = yield* Effect.promise(async () => {
          const response = await submit();
          expect(response.status).toBe(202);
          return (await response.json()) as { messageId: string };
        });
        yield* roleChat().awaitIdle;
        yield* Effect.promise(async () => {
          expect(await (await send(handler, "GET", memoryPath, admin)).json()).toEqual({
            current: null,
          });
          expect(await readProjectChat(handler, admin)).toContainEqual(
            expect.objectContaining({ id: `${accepted.messageId}/memory-failed`, taskId }),
          );
          expect(await (await submit()).json()).toEqual(accepted);
        });
        yield* roleChat().awaitIdle;
        yield* Effect.promise(async () => {
          const memory = await send(handler, "GET", memoryPath, admin);
          expect(memory.status).toBe(200);
          expect(await memory.json()).toMatchObject({
            current: {
              revision: 1,
              organizationRevision: 1,
              content: "Cite primary sources before summaries.",
              source: { kind: "feedback", id: accepted.messageId, projectId: "project-1", taskId },
            },
          });
          const withdraw = await send(handler, "PUT", memoryPath, admin, {
            requestId: "withdraw-learned",
            expectedRevision: 1,
            content: null,
          });
          expect(withdraw.status).toBe(200);
          expect(await (await submit()).json()).toEqual(accepted);
        });
        yield* roleChat().awaitIdle;
        yield* Effect.promise(async () => {
          expect(await (await send(handler, "GET", memoryPath, admin)).json()).toMatchObject({
            current: { revision: 2, content: null, withdrawsRevision: 1 },
          });
          const saved = await send(handler, "PUT", memoryPath, admin, {
            requestId: "manual-after-withdrawal",
            expectedRevision: 2,
            content: "Check the publication date.",
          });
          expect(saved.status).toBe(200);
          expect(await saved.json()).toMatchObject({
            memory: { current: { revision: 3, content: "Check the publication date." } },
          });
          const history = await send(handler, "GET", `${memoryPath}?beforeRevision=4`, admin);
          expect(await history.json()).toMatchObject({
            revisions: [
              { revision: 3 },
              { revision: 2 },
              { revision: 1, source: { id: accepted.messageId } },
            ],
          });
          const chat = await readProjectChat(handler, admin);
          expect(chat.filter((message) => message.kind === "role_feedback")).toEqual([
            expect.objectContaining({ id: privateSource.messageId, taskId }),
            expect.objectContaining({ id: accepted.messageId, text: feedback.text, taskId }),
          ]);
          expect(extractionAttempts).toBe(2);
        });
      }),
    {
      roleChat: true,
      memoryOutput: (prompt) => {
        if (prompt.includes(privateSentence))
          return { kind: "add", content: `Use this price. ${privateSentence}` };
        if (!prompt.includes("cite the original report")) return { kind: "skip" };
        expect(prompt).toContain("Recorded source:");
        expect(prompt).not.toContain("End of the recorded feedback.");
        expect(prompt.length).toBeLessThan(PROVIDER_SEND_TURN_MAX_INPUT_CHARS);
        extractionAttempts++;
        return extractionAttempts === 1
          ? null
          : { kind: "add", content: "Cite primary sources before summaries." };
      },
    },
  );
});

it.effect("uses the tool-free binding for feedback and honors configured role limits", () => {
  const memoryStarts: { cwd: string; model: string }[] = [];
  return withServer(
    (handler, _calls, awaitGoal, _store, _before, _token, roleChat) =>
      Effect.gen(function* () {
        const admin = yield* Effect.promise(() => signIn(handler));
        const taskId = yield* Effect.promise(async () => {
          const response = await send(handler, "POST", path, admin, {
            requestId: "memory-limits-goal",
            goal: "Compare sources",
          });
          expect(response.status).toBe(200);
          return ((await response.json()) as { taskId: string }).taskId;
        });
        yield* awaitGoal(taskId);
        yield* roleChat().awaitIdle;
        memoryStarts.length = 0;
        const limited = yield* Effect.promise(async () => {
          const submit = (roleId: string) =>
            send(handler, "POST", chatPath, admin, {
              kind: "feedback",
              requestId: `memory-feedback-${roleId}`,
              roleId,
              task: { taskId },
              text: "Compare primary sources before summarizing.",
            });
          expect((await submit("independent")).status).toBe(202);
          expect((await submit("limited-tools")).status).toBe(202);
          const response = await submit("limited-tokens");
          expect(response.status).toBe(202);
          return (await response.json()) as { messageId: string };
        });
        yield* roleChat().awaitIdle;
        expect(memoryStarts.map(({ model }) => model).sort()).toEqual([
          "model-1",
          "role-answer-model",
        ]);
        const chat = yield* Effect.promise(() => readProjectChat(handler, admin));
        expect(chat).toContainEqual(
          expect.objectContaining({
            id: `${limited.messageId}/memory-failed`,
            actorId: "workbench",
            taskId,
          }),
        );
      }),
    { roleChat: true, memoryStarts },
  );
});

it.effect("resumes Codex memory extraction and reuses its saved result", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped();
      const dbPath = `${directory}/workbench.sqlite`;
      const invocationPath = `${directory}/codex-invocations`;
      const extracting = yield* Deferred.make<void>();
      const feedbackText = "Compare the original sources before summarizing.";
      const learned = "Compare primary sources before summarizing.";
      const binaryPath = writeFakeCli({
        directory,
        name: "codex",
        source: `
          import assert from "node:assert/strict";
          import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
          const args = process.argv.slice(2);
          if (args.slice(-3).join(" ") === "mcp list --json") {
            console.log(JSON.stringify([{ name: "publish", enabled: true }]));
          } else {
            let prompt = "";
            process.stdin.setEncoding("utf8");
            for await (const chunk of process.stdin) prompt += chunk;
            const feedback = prompt.includes(${JSON.stringify(feedbackText)});
            if (feedback) appendFileSync(${JSON.stringify(invocationPath)}, process.cwd() + "\\n");
            const configs = args.flatMap((arg, i) =>
              arg === "--config" || arg === "-c" ? [args[i + 1]] : []);
            assert.equal(args[0], "exec");
            assert.ok(args.includes("--ephemeral"));
            assert.equal(args[args.indexOf("-s") + 1], "read-only");
            assert.equal(args[args.indexOf("--model") + 1], "model-1");
            for (const setting of ["shell_tool", "connectors", "plugins", "apps", "hooks"]) {
              assert.equal(configs.findLast((arg) => arg.startsWith(\`features.\${setting}=\`)),
                \`features.\${setting}=false\`);
            }
            assert.ok(!args.includes("--enable") && !args.includes("--enable=shell_tool"));
            assert.equal(configs.findLast((arg) => arg.startsWith("approval_policy=")),
              'approval_policy="never"');
            assert.equal(configs.findLast((arg) => arg.startsWith("mcp_servers.publish.enabled=")),
              "mcp_servers.publish.enabled=false");
            const schema = JSON.parse(readFileSync(args[args.indexOf("--output-schema") + 1], "utf8"));
            assert.deepEqual(schema.required, ["operation"]);
            assert.deepEqual(schema.properties.operation.anyOf.map((variant) => variant.properties.kind.enum[0]),
              ["skip", "add", "replace", "withdraw"]);
            const operation = feedback
              ? { kind: "add", content: ${JSON.stringify(learned)} }
              : { kind: "skip" };
            writeFileSync(args[args.indexOf("--output-last-message") + 1], JSON.stringify({ operation }));
          }
        `,
      });
      const textGeneration = yield* makeCodexTextGeneration(
        decodeCodexSettings({
          binaryPath,
          launchArgs:
            '-c approval_policy="on-request" -c features.shell_tool=true --enable shell_tool --enable=shell_tool',
        }),
        codexFixtureEnv,
        Effect.succeed([
          {
            slug: "fallback",
            name: "Fallback",
            isDefault: true,
            isCustom: false,
            capabilities: null,
          },
        ]),
      ).pipe(Effect.provide(config));
      const { feedback, receipt } = yield* withServer(
        (handler, calls, awaitGoal) =>
          Effect.gen(function* () {
            const admin = yield* Effect.promise(() => signIn(handler));
            const { taskId } = yield* Effect.promise(async () => {
              const response = await send(handler, "POST", path, admin, {
                requestId: "restart-memory-goal",
                goal: "Compare sources",
              });
              expect(response.status).toBe(200);
              return (await response.json()) as { taskId: string };
            });
            yield* awaitGoal(taskId);
            expect(calls).toEqual(["plan", "leaf", "synthesis"]);
            const feedback = {
              kind: "feedback",
              requestId: "restart-memory-feedback",
              roleId: "leaf",
              task: { taskId },
              text: feedbackText,
            };
            const receipt = yield* Effect.promise(async () => {
              const response = await send(handler, "POST", chatPath, admin, feedback);
              expect(response.status).toBe(202);
              return (await response.json()) as { messageId: string };
            });
            yield* Deferred.await(extracting);
            return { feedback, receipt };
          }),
        {
          dbPath,
          roleChat: true,
          onMemoryResult: (prompt) =>
            prompt.includes(feedbackText)
              ? Deferred.succeed(extracting, undefined).pipe(Effect.andThen(Effect.never))
              : Effect.void,
        },
      );
      using log = vi.spyOn(console, "log");
      yield* withServer(
        (handler, _calls, _idle, _store, _before, _token, roleChat) =>
          Effect.gen(function* () {
            const admin = yield* Effect.promise(() => signIn(handler));
            yield* roleChat().awaitIdle;
            expect(log).toHaveBeenCalledWith(
              expect.stringContaining("WARN"),
              "Role memory learning remains pending",
              expect.objectContaining({
                stage: "apply",
                eventId: receipt.messageId,
                taskId: feedback.task.taskId,
              }),
            );
            yield* Effect.promise(async () => {
              expect(await readProjectChat(handler, admin)).toContainEqual(
                expect.objectContaining({ id: `${receipt.messageId}/memory-failed` }),
              );
              expect(
                await (await send(handler, "GET", roleMemoryPath("team-1", "leaf"), admin)).json(),
              ).toEqual({ current: null });
            });
          }),
        {
          dbPath,
          reopen: true,
          roleChat: true,
          prepareDatabase(database) {
            database.exec(`CREATE TEMP TRIGGER reject_memory_write BEFORE INSERT ON workbench_role_memory_revisions
              BEGIN SELECT RAISE(ABORT, 'test memory write failure'); END;`);
          },
          textGeneration,
        },
      );
      expect(yield* fs.exists(invocationPath)).toBe(true);
      const invocations = yield* fs.readFileString(invocationPath);
      const [cwd] = invocations.trimEnd().split("\n");
      expect(invocations.trimEnd().split("\n")).toEqual([
        expect.stringContaining("workbench-memory-"),
      ]);
      expect(yield* fs.exists(cwd!)).toBe(false);
      yield* withServer(
        (handler, _calls, _idle, _store, _before, _token, roleChat) =>
          Effect.gen(function* () {
            const admin = yield* Effect.promise(() => signIn(handler));
            yield* roleChat().awaitIdle;
            yield* Effect.promise(async () => {
              const response = await send(handler, "POST", chatPath, admin, feedback);
              expect(response.status).toBe(202);
              expect(await response.json()).toEqual(receipt);
            });
            yield* roleChat().awaitIdle;
            yield* Effect.promise(async () => {
              const memory = await send(handler, "GET", roleMemoryPath("team-1", "leaf"), admin);
              expect(memory.status).toBe(200);
              expect(await memory.json()).toMatchObject({
                current: {
                  revision: 1,
                  content: learned,
                  source: { kind: "feedback", id: receipt.messageId },
                },
              });
              expect(
                (await readProjectChat(handler, admin)).filter(
                  ({ kind }) => kind === "role_feedback",
                ),
              ).toEqual([expect.objectContaining({ id: receipt.messageId, text: feedbackText })]);
            });
            const limitedReceipts = yield* Effect.promise(() =>
              Promise.all(
                ["independent", "limited-tools", "limited-tokens"].map(async (roleId) => {
                  const response = await send(handler, "POST", chatPath, admin, {
                    ...feedback,
                    requestId: `codex-feedback-${roleId}`,
                    roleId,
                  });
                  expect(response.status).toBe(202);
                  return (await response.json()) as { messageId: string };
                }),
              ),
            );
            yield* roleChat().awaitIdle;
            yield* Effect.promise(async () => {
              const chat = await readProjectChat(handler, admin);
              for (const { messageId } of limitedReceipts) {
                expect(chat).toContainEqual(
                  expect.objectContaining({ id: messageId, kind: "role_feedback" }),
                );
                expect(chat).toContainEqual(
                  expect.objectContaining({ id: `${messageId}/memory-failed` }),
                );
              }
            });
          }),
        { dbPath, reopen: true, roleChat: true, textGeneration },
      );
      expect(yield* fs.readFileString(invocationPath)).toBe(invocations);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("learns from the recorded task retrospective while preserving the original attempt", () =>
  Effect.gen(function* () {
    const extracted = yield* Deferred.make<void>();
    const taskPrompts: { stage: string; prompt: string }[] = [];
    const memoryStarts: { cwd: string; model: string }[] = [];
    yield* withServer(
      (handler, _calls, awaitGoal, _store, _before, _token, roleChat) =>
        Effect.gen(function* () {
          const admin = yield* Effect.promise(() => signIn(handler));
          const taskId = yield* Effect.promise(async () => {
            const response = await send(handler, "POST", path, admin, {
              requestId: "retrospective-source",
              goal: "Prepare a project-specific source review",
            });
            expect(response.status).toBe(200);
            return ((await response.json()) as { taskId: string }).taskId;
          });
          yield* awaitGoal(taskId);
          yield* Deferred.await(extracted);
          yield* roleChat().awaitIdle;
          expect(taskPrompts.map(({ stage }) => stage)).not.toContain("role-memory");
          expect(memoryStarts).toEqual([
            { cwd: expect.stringContaining("workbench-memory-"), model: "model-1" },
          ]);
          yield* Effect.promise(async () => {
            const memory = await send(handler, "GET", roleMemoryPath("team-1", "leaf"), admin);
            expect(memory.status).toBe(200);
            expect(await memory.json()).toMatchObject({
              current: {
                content: "Identify the evidence that supports each finding.",
                source: {
                  kind: "retrospective",
                  projectId: "project-1",
                  taskId,
                  stepId: "leaf",
                  attempt: 1,
                },
              },
            });
            const response = await send(handler, "GET", `${path}/${taskId}`, admin);
            expect(decodeGoal(await response.json())).toMatchObject({
              status: "completed",
              steps: [{ id: "leaf", attempt: 1, output: "Internal leaf evidence" }],
            });
          });
        }),
      {
        roleChat: true,
        taskPrompts,
        memoryStarts,
        goalOutput: (stage) =>
          stage === "leaf"
            ? {
                needsInput: false,
                text: "Internal leaf evidence",
                handoff: {
                  conclusions: ["Each finding links to its original source."],
                  measurements: ["Project-specific figures"],
                  unresolved: [],
                  evidence: [
                    { kind: "own-output", stance: "supports", quote: "Internal leaf evidence" },
                  ],
                },
              }
            : undefined,
        memoryOutput: (prompt) => {
          expect(prompt).toContain("Each finding links to its original source.");
          expect(prompt).not.toContain("Internal leaf evidence");
          expect(prompt).not.toContain("Project-specific figures");
          expect(prompt).not.toContain("Prepare a project-specific source review");
          expect(prompt).not.toContain("t3_submit_output");
          return { kind: "add", content: "Identify the evidence that supports each finding." };
        },
        onMemoryResult: () => Deferred.succeed(extracted, undefined).pipe(Effect.asVoid),
      },
    );
  }),
);

it.effect(
  "uses fitting role memory across projects and receipts list only the entries sent",
  () => {
    const taskPrompts: { stage: string; prompt: string }[] = [];
    const prompts = (stage: string) =>
      taskPrompts.filter((turn) => turn.stage === stage).map(({ prompt }) => prompt);
    return withServer(
      (handler, _calls, awaitGoal, _store, _before, _token, roleChat) =>
        Effect.gen(function* () {
          const admin = yield* Effect.promise(() => signIn(handler));
          const goal = async (projectId: string) => {
            const response = await send(
              handler,
              "POST",
              `/api/workbench/projects/${projectId}/goals`,
              admin,
              {
                requestId: "budget-goal",
                goal: "Research the figures in the original report",
              },
            );
            expect(response.status).toBe(200);
            return ((await response.json()) as { taskId: string }).taskId;
          };
          const sourceTaskId = yield* Effect.promise(() => goal("project-1"));
          yield* awaitGoal(sourceTaskId);
          const feedback = yield* Effect.promise(async () => {
            const manual = await send(handler, "PUT", roleMemoryPath("team-1", "leaf"), admin, {
              requestId: "too-large-memory",
              expectedRevision: 0,
              content: "Oversized private-free guidance ".repeat(
                PROVIDER_SEND_TURN_MAX_INPUT_CHARS / 20,
              ),
            });
            expect(manual.status).toBe(200);
            const response = await send(handler, "POST", chatPath, admin, {
              kind: "feedback",
              requestId: "budget-feedback",
              roleId: "leaf",
              task: { taskId: sourceTaskId },
              text: "Prefer the latest edition of the original report in Cedar.",
            });
            expect(response.status).toBe(202);
            return (await response.json()) as { messageId: string };
          });
          yield* roleChat().awaitIdle;
          const laterTaskId = yield* Effect.promise(() => goal("project-2"));
          yield* awaitGoal(laterTaskId);
          const guidance = "Check the edition of a primary source before quoting it.";
          expect(prompts("leaf")[1]).toContain(guidance);
          expect(prompts("leaf")[1]).not.toContain("Oversized private-free guidance");
          expect(prompts("leaf")[1]).not.toContain("Cedar");
          expect(prompts("plan")[1]).not.toContain(guidance);
          yield* Effect.promise(async () => {
            const response = await send(
              handler,
              "GET",
              `/api/workbench/projects/project-2/goals/${laterTaskId}/steps/leaf/activity`,
              admin,
            );
            expect(response.status).toBe(200);
            expect(await response.json()).toMatchObject({
              roleMemory: { revision: 2, entryIds: [feedback.messageId] },
            });
          });
          const otherTask = yield* Effect.promise(() => goal("project-3"));
          yield* awaitGoal(otherTask);
          expect(prompts("leaf")[2]).not.toContain(guidance);
        }),
      {
        roleChat: true,
        taskPrompts,
        memoryOutput: (prompt) =>
          prompt.includes("latest edition")
            ? { kind: "add", content: "Check the edition of a primary source before quoting it." }
            : { kind: "skip" },
      },
    );
  },
);

it.effect(
  "reads memory sent before an evidence continuation on the exact historical attempt",
  () => {
    const guidance = `Keep the research scope explicit. ${"x".repeat(106_000)}`;
    const evidence = `Published meter readings. ${"a".repeat(2_000)}`;
    const taskPrompts: { stage: string; prompt: string }[] = [];
    return withServer(
      (handler, _calls, awaitGoal, persisted) =>
        Effect.gen(function* () {
          const admin = yield* Effect.promise(() => signIn(handler));
          const taskId = yield* Effect.promise(async () => {
            const saved = await send(handler, "PUT", roleMemoryPath("team-1", "leaf"), admin, {
              requestId: "continuation-memory",
              expectedRevision: 0,
              content: guidance,
            });
            expect(saved.status).toBe(200);
            const response = await send(handler, "POST", path, admin, {
              requestId: "continuation-goal",
              goal: "Report the measured usage",
            });
            expect(response.status).toBe(200);
            return ((await response.json()) as { taskId: string }).taskId;
          });
          yield* awaitGoal(taskId);
          yield* Effect.promise(async () => {
            const task = decodeGoal(
              await (await send(handler, "GET", `${path}/${taskId}`, admin)).json(),
            );
            expect(task.status).toBe("completed");
            const leaf = taskPrompts.filter(({ stage }) => stage === "leaf");
            expect(leaf).toHaveLength(2);
            expect(leaf[0]?.prompt).toContain(guidance);
            expect(leaf[1]?.prompt).toContain("Authorized excerpts:");
            expect(leaf[1]?.prompt).not.toContain(guidance);
            const activityPath = `${path}/${taskId}/steps/leaf/activity`;
            const current = await send(handler, "GET", activityPath, admin);
            expect(current.status).toBe(200);
            expect(await current.json()).toMatchObject({
              attempt: 1,
              roleMemory: { revision: 1, entryIds: ["manual/1"] },
            });
            await advanceLeafAttempt(persisted(), taskId, "leaf");
            const newer = await send(handler, "GET", `${activityPath}?expectedAttempt=2`, admin);
            expect(newer.status).toBe(200);
            expect(await newer.json()).not.toHaveProperty("roleMemory");
            const historical = await send(
              handler,
              "GET",
              `${activityPath}?expectedAttempt=2&historicalAttempt=1`,
              admin,
            );
            expect(historical.status).toBe(200);
            expect(await historical.json()).toMatchObject({
              attempt: 1,
              roleMemory: { revision: 1, entryIds: ["manual/1"] },
            });
          });
        }),
      {
        roleChat: true,
        taskPrompts,
        goalOutput: (stage, prompt) => {
          if (stage === "plan") {
            return {
              message: "Delegate",
              needsInput: false,
              steps: ["source", "leaf"].map((id) => ({
                id,
                nodeId: "leaf",
                input: "Research",
                dependsOn: id === "leaf" ? ["source"] : [],
                expectedOutput: "Evidence",
                taskType: "research",
              })),
            };
          }
          if (stage === "source") {
            return {
              needsInput: false,
              text: evidence,
              handoff: {
                conclusions: ["Published figures are available"],
                measurements: [],
                unresolved: [],
                evidence: [
                  { kind: "own-output", stance: "supports", quote: "Published meter readings." },
                ],
              },
            };
          }
          if (stage === "leaf" && !prompt.includes("Authorized excerpts:")) {
            const upstream = JSON.parse(prompt.split("Upstream outputs: ")[1]!.split("\n")[0]!);
            return {
              needsInput: false,
              text: "Read the measurements in full",
              evidenceRequests: Array.from({ length: 4 }, (_, start) => ({
                reference: upstream[0].handoff.evidence[0].reference,
                range: { start, end: start + 2_000 },
              })),
            };
          }
          return undefined;
        },
      },
    );
  },
);

it.effect("preserves a manual save made during role memory extraction across restart", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "workbench-memory-conflict-" });
      const dbPath = `${directory}/state.sqlite`;
      const extracting = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      const memoryPath = roleMemoryPath("team-1", "leaf");
      const feedbackText = "Use a checklist when comparing reports.";
      yield* withServer(
        (handler, _calls, awaitGoal, _store, _before, _token, roleChat) =>
          Effect.gen(function* () {
            const admin = yield* Effect.promise(() => signIn(handler));
            const feedback = yield* Effect.promise(async () => {
              const response = await send(handler, "POST", path, admin, {
                requestId: "conflict-goal",
                goal: "Compare evidence",
              });
              expect(response.status).toBe(200);
              const { taskId } = (await response.json()) as { taskId: string };
              return {
                kind: "feedback",
                requestId: "conflict-feedback",
                roleId: "leaf",
                task: { taskId },
                text: feedbackText,
              };
            });
            yield* awaitGoal(feedback.task.taskId);
            const sent = yield* Effect.promise(() =>
              send(handler, "POST", chatPath, admin, feedback),
            );
            expect(sent.status).toBe(202);
            yield* Deferred.await(extracting);
            const saved = yield* Effect.promise(() =>
              send(handler, "PUT", memoryPath, admin, {
                requestId: "manual-wins",
                expectedRevision: 0,
                content: "Compare sources using their published methodology.",
              }),
            );
            expect(saved.status).toBe(200);
            yield* Deferred.succeed(finish, undefined);
            yield* roleChat().awaitIdle;
          }),
        {
          dbPath,
          roleChat: true,
          memoryOutput: (prompt) =>
            prompt.includes(feedbackText)
              ? { kind: "add", content: "Make a checklist." }
              : { kind: "skip" },
          onMemoryResult: (prompt) =>
            prompt.includes(feedbackText)
              ? Deferred.succeed(extracting, undefined).pipe(Effect.andThen(Deferred.await(finish)))
              : Effect.void,
        },
      );
      yield* withServer(
        async (handler) => {
          const admin = await signIn(handler);
          const history = await send(handler, "GET", `${memoryPath}?beforeRevision=3`, admin);
          expect(history.status).toBe(200);
          expect(await history.json()).toMatchObject({
            revisions: [
              {
                revision: 1,
                content: "Compare sources using their published methodology.",
                source: { kind: "manual" },
              },
            ],
          });
        },
        { dbPath, reopen: true, roleChat: true },
      );
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("reads the sent input and registered citations after a goal replan", () => {
  const originalInput = "Research **original** counts.\n\n  Keep indentation.";
  const amendedInput = "Research only amended counts.";
  const paragraph = "## Original reading\n\n- 42 kWh";
  const report = "**Counterevidence**\n\n  Calibration overdue.";
  const taskPrompts: Array<{ stage: string; prompt: string }> = [];
  return withServer(
    (handler, _calls, awaitIdle, persisted) =>
      Effect.gen(function* () {
        const admin = yield* Effect.promise(() => signIn(handler));
        const taskId = yield* Effect.promise(async () => {
          const response = await send(handler, "POST", path, admin, {
            goal: "Compare readings",
            requestId: "historical-evidence-replan",
          });
          expect(response.status).toBe(200);
          return ((await response.json()) as { taskId: string }).taskId;
        });
        yield* awaitIdle(taskId);
        const taskPath = `${path}/${taskId}`;
        const initial = persisted().get(taskId);
        expect(initial.status).toBe("completed");
        const planVersionId = initial.execution!.workflowVersionId!;
        const [own, upstream] = initial.steps[1]!.handoff!.evidence.map(
          ({ reference }) => reference,
        );
        expect(upstream).toMatchObject({ stepId: "leaf", attempt: 1, blockId: "reading" });
        const latestReport = persisted().leafActivity(taskId, "report", 1)!;
        // Simulate an accepted report from before activity rows carried registered handoffs.
        delete latestReport.activity.registeredHandoff;
        yield* sqliteEffect(() =>
          persisted().saveActivity(taskId, latestReport.key, latestReport.activity),
        ).pipe(TestClock.withLive);
        const response = yield* Effect.promise(() =>
          send(handler, "POST", `${taskPath}/adjustments`, admin, {
            requestId: "change-reading-plan",
            action: "replan",
            stepId: "leaf",
            nodeId: "leaf",
            attempt: 1,
            planVersionId,
            text: amendedInput,
          }),
        );
        expect(response.status).toBe(202);
        yield* awaitIdle(taskId);
        const current = persisted().get(taskId);
        expect(current.status).toBe("completed");
        expect(current.steps).toMatchObject([
          { id: "leaf", input: amendedInput, attempt: 2 },
          { id: "report", attempt: 2 },
        ]);
        yield* Effect.promise(async () => {
          const history = (stepId: string) =>
            send(
              handler,
              "GET",
              `${taskPath}/steps/${stepId}/messages?expectedAttempt=2&historicalAttempt=1`,
              admin,
            );
          const [reading, summary] = await Promise.all([history("leaf"), history("report")]);
          expect(reading.status).toBe(200);
          expect(summary.status).toBe(200);
          expect.soft(await reading.json()).toMatchObject({
            attemptDetails: {
              input: originalInput,
              sentInput: taskPrompts.find(({ stage }) => stage === "leaf")!.prompt,
              planVersionId,
              output: paragraph,
            },
          });
          expect.soft(await summary.json()).toMatchObject({
            attemptDetails: {
              output: report,
              handoff: {
                evidence: [
                  { stance: "opposes", reference: own },
                  { stance: "supports", reference: upstream },
                ],
              },
            },
          });
          const evidencePath = `${taskPath}/evidence/read`;
          const historical = { stepId: "report", attempt: 1 };
          const currentReference = current.steps[1]!.handoff!.evidence[1]!.reference;
          const currentRead = await send(handler, "POST", evidencePath, admin, {
            reference: currentReference,
          });
          expect(currentRead.status).toBe(200);
          expect(await currentRead.json()).toMatchObject({
            reference: currentReference,
            text: "Amended reading",
          });
          for (const [reference, text] of [
            [own, report],
            [upstream, paragraph],
          ] as const) {
            const read = await send(handler, "POST", evidencePath, admin, {
              reference,
              historical,
            });
            expect.soft(read.status).toBe(200);
            expect.soft(await read.json()).toMatchObject({ reference, text });
            expect((await send(handler, "POST", evidencePath, admin, { reference })).status).toBe(
              422,
            );
          }
          expect(
            (await send(handler, "POST", evidencePath, undefined, { reference: own, historical }))
              .status,
          ).toBe(401);
          for (const body of [
            { reference: own, historical: { stepId: "leaf", attempt: 1 } },
            { reference: own, historical: { stepId: "report", attempt: 2 } },
            { reference: { ...upstream, attempt: 2 }, historical },
            { reference: currentReference, historical },
            { reference: upstream, historical, range: { start: 0, end: upstream!.end + 1 } },
            { reference: { ...upstream, digest: "0".repeat(64) }, historical },
            {
              reference: { ...upstream, sourceRevision: upstream!.sourceRevision! + 1 },
              historical,
            },
          ]) {
            expect((await send(handler, "POST", evidencePath, admin, body)).status).toBe(422);
          }
          const wrongProject = evidencePath.replace("project-1", "other-project");
          expect(
            (await send(handler, "POST", wrongProject, admin, { reference: own, historical }))
              .status,
          ).toBe(404);
        });
        const oldReading = persisted().leafActivity(taskId, "leaf", 1)!;
        delete oldReading.activity.planVersionId;
        delete oldReading.activity.sentInput;
        yield* sqliteEffect(() =>
          persisted().saveActivity(taskId, oldReading.key, oldReading.activity),
        ).pipe(TestClock.withLive);
        yield* Effect.promise(async () => {
          const legacy = await send(
            handler,
            "GET",
            `${taskPath}/steps/leaf/messages?expectedAttempt=2&historicalAttempt=1`,
            admin,
          );
          expect(legacy.status).toBe(200);
          const payload = await legacy.json();
          expect(payload).toMatchObject({ attemptDetails: { input: originalInput } });
          expect(payload).not.toHaveProperty("attemptDetails.sentInput");
        });
      }),
    {
      taskPrompts,
      adjustmentOutput: () => ({
        decision: "confirm",
        message: "Use amended counts.",
        replacement: { input: amendedInput, expectedOutput: "Amended readings" },
      }),
      goalOutput(stage, prompt) {
        if (stage === "plan")
          return {
            message: "Delegate",
            needsInput: false,
            steps: [
              {
                id: "leaf",
                nodeId: "leaf",
                input: originalInput,
                dependsOn: [],
                expectedOutput: "Readings",
                taskType: "research",
              },
              {
                id: "report",
                nodeId: "leaf",
                input: "Compare readings",
                dependsOn: ["leaf"],
                expectedOutput: "Comparison",
                taskType: "research",
              },
            ],
          };
        if (stage !== "leaf" && stage !== "report") return;
        const upstream = JSON.parse(/^Upstream outputs: (.+)$/m.exec(prompt)![1]!);
        const ownId = stage === "leaf" ? "reading" : "calibration";
        return {
          version: 2,
          needsInput: false,
          blocks: [
            {
              id: ownId,
              markdown:
                stage === "leaf"
                  ? prompt.includes(amendedInput)
                    ? "Amended reading"
                    : paragraph
                  : report,
            },
          ],
          handoff: {
            conclusions: ["Check calibration"],
            measurements: [],
            unresolved: [],
            evidence:
              stage === "leaf"
                ? [{ kind: "paragraph", stance: "supports", blockId: ownId }]
                : [
                    { kind: "paragraph", stance: "opposes", blockId: ownId },
                    {
                      kind: "dependency",
                      stance: "supports",
                      reference: upstream[0].handoff.evidence[0].reference,
                    },
                  ],
          },
        };
      },
    },
  );
});

it.effect("reads a persisted goal's leaf history through authenticated project scope", () =>
  withServer(async (handler, calls) => {
    const admin = await signIn(handler);
    const submitted = await send(handler, "POST", path, admin, {
      goal: "Research with internal history",
      requestId: "history-goal",
    });
    const { taskId } = (await submitted.json()) as { taskId: string };
    await expect
      .poll(
        async () =>
          (
            (await (await send(handler, "GET", `${path}/${taskId}`, admin)).json()) as {
              status: string;
            }
          ).status,
      )
      .toBe("completed");
    const historyPath = `${path}/${taskId}/steps/leaf/messages`;
    const response = await send(handler, "GET", historyPath, admin);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      messages: [{ role: "assistant", text: "Internal leaf evidence" }],
      nextCursor: null,
    });
    expect((await send(handler, "GET", historyPath)).status).toBe(401);
    expect(
      (await send(handler, "GET", historyPath.replace("project-1", "other-project"), admin)).status,
    ).toBe(404);
    expect(
      (await send(handler, "POST", historyPath, admin, { text: "Continue leaf" })).status,
    ).not.toBe(200);
    expect(calls).toEqual(["plan", "leaf", "synthesis"]);
  }),
);

it.effect("serves a step the live plan dropped by its archived round identity", () =>
  withServer(
    Effect.fnUntraced(function* (handler, _calls, awaitIdle, persisted) {
      const admin = yield* Effect.promise(() => signIn(handler));
      const submitted = yield* Effect.promise(() =>
        send(handler, "POST", path, admin, {
          goal: "Archived dropped step",
          requestId: "archived-dropped-step",
        }),
      );
      const { taskId } = (yield* Effect.promise(() => submitted.json())) as { taskId: string };
      yield* awaitIdle(taskId);
      const store = persisted();
      const planVersionId = store.get(taskId).execution!.workflowVersionId!;
      store.mutate(taskId, (state) => {
        state.rounds = [
          {
            roundId: "round-dropped",
            planVersionId,
            endedAt: "2026-01-01T00:00:00.000Z",
            reason: "replanned",
          },
        ];
      });
      // The step is only in the archived round; the live goal no longer lists it.
      store.saveActivity(taskId, "leaf/dropped/2/saved", {
        attempt: 2,
        output: "Dropped archived output",
      });
      // A recurring attempt ordinal from elsewhere must not leak through a valid round id.
      store.saveActivity(taskId, "leaf/dropped/1/other", {
        attempt: 1,
        output: "Foreign attempt output",
      });
      // The frozen round owns the exact leaf key it archived for the dropped step.
      store.saveRoundSnapshot(taskId, "round-dropped", {
        taskId,
        goal: "Archived dropped step",
        status: "completed",
        message: "",
        result: null,
        steps: [],
        leafKeys: { dropped: { attempt: 2, key: "leaf/dropped/2/saved" } },
      });
      const stepPath = `${path}/${taskId}/steps/dropped`;
      yield* Effect.promise(async () => {
        // Without the round identity the live step is gone.
        expect((await send(handler, "GET", `${stepPath}/activity`, admin)).status).toBe(404);
        const archived = await send(
          handler,
          "GET",
          `${stepPath}/activity?round=round-dropped&historicalAttempt=2`,
          admin,
        );
        expect(archived.status).toBe(200);
        expect(await archived.json()).toMatchObject({ stepId: "dropped", attempt: 2 });
        // A valid round paired with an arbitrary attempt is refused (frozen ownership).
        expect(
          (
            await send(
              handler,
              "GET",
              `${stepPath}/activity?round=round-dropped&historicalAttempt=1`,
              admin,
            )
          ).status,
        ).toBe(404);
        // A round that is not part of the task is refused.
        expect(
          (
            await send(
              handler,
              "GET",
              `${stepPath}/activity?round=round-foreign&historicalAttempt=2`,
              admin,
            )
          ).status,
        ).toBe(404);
      });
    }),
  ),
);

it.effect(
  "reads only the pinned leaf attempt and independently reports unavailable AgentTrail",
  () =>
    withServer(
      Effect.fnUntraced(function* (handler, calls, awaitIdle, persisted, beforeNextActivityRead) {
        const admin = yield* Effect.promise(() => signIn(handler));
        const submitted = yield* Effect.promise(() =>
          send(handler, "POST", path, admin, {
            goal: "Pinned attempt evidence",
            requestId: "pinned-history",
          }),
        );
        const { taskId } = (yield* Effect.promise(() => submitted.json())) as { taskId: string };
        yield* awaitIdle(taskId);
        const store = persisted();
        expect(store.get(taskId).status).toBe("completed");
        yield* Effect.promise(() => advanceLeafAttempt(store, taskId));
        const startedAt = DateTime.makeUnsafe("2026-11-29T00:00:00Z");
        const writeFixture = (write: () => void) => sqliteEffect(write).pipe(TestClock.withLive);
        yield* writeFixture(() => {
          store.saveActivity(taskId, "leaf/leaf/2/saved", {
            attempt: 1,
            turn: {
              threadId: "current-leaf",
              turnId: "current-turn",
              startedAt: DateTime.toEpochMillis(startedAt),
            },
            output: "Saved output",
          });
          store.saveActivity(taskId, "leaf/leaf/3/future", {
            attempt: 1,
            turn: { threadId: "future-leaf", turnId: "future-turn" },
          });
          store.saveActivity(taskId, "leaf/leaf/2/nested/1/hash", {
            attempt: 1,
            turn: { threadId: "nested", turnId: "nested" },
          });
          store.saveActivity(taskId, "plan/root", {
            attempt: 1,
            turn: { threadId: "private-root", turnId: "root-turn" },
          });
        });
        const stepPath = `${path}/${taskId}/steps/leaf`;
        yield* Effect.promise(async () => {
          expect(
            await (await send(handler, "GET", `${stepPath}/messages`, admin)).json(),
          ).toMatchObject({
            messages: [{ text: "current-leaf" }],
            nextCursor: null,
          });
          const activity = await send(handler, "GET", `${stepPath}/activity`, admin);
          expect(activity.status).toBe(200);
          expect(await activity.json()).toMatchObject({
            stepId: "leaf",
            attempt: 2,
            agentTrail: {
              available: false,
              reasonCode: "unlinked",
              reason: expect.stringContaining("AgentTrail"),
            },
            lastActivityAt: DateTime.formatIso(startedAt),
            currentAction: "已完成",
            activities: [{ stepId: "leaf", actor: "T3", attempt: 2 }],
          });
          const earlierHistory = await send(
            handler,
            "GET",
            `${stepPath}/messages?expectedAttempt=2&historicalAttempt=1`,
            admin,
          );
          expect(earlierHistory.status).toBe(200);
          expect(await earlierHistory.json()).toMatchObject({
            messages: [{ text: "Internal leaf evidence" }],
            nextCursor: null,
            attemptDetails: { input: "Research", output: "Internal leaf evidence" },
          });
          const earlier = await send(
            handler,
            "GET",
            `${stepPath}/activity?expectedAttempt=2&historicalAttempt=1`,
            admin,
          );
          expect(earlier.status).toBe(200);
          expect(await earlier.json()).toMatchObject({
            stepId: "leaf",
            attempt: 1,
            currentAction: "尝试已结束",
          });
        });
        yield* writeFixture(() =>
          store.saveActivity(taskId, "leaf/leaf/1/1/pre-provider", {
            attempt: 1,
            preProviderFailure: {
              message: "Workspace is unavailable",
              time: DateTime.formatIso(startedAt),
            },
          }),
        );
        yield* Effect.promise(async () => {
          expect(
            await (
              await send(
                handler,
                "GET",
                `${stepPath}/messages?expectedAttempt=2&historicalAttempt=1`,
                admin,
              )
            ).json(),
          ).toEqual({
            messages: [],
            nextCursor: null,
            attemptDetails: { input: "Research", failureSummary: "Workspace is unavailable" },
          });
          for (const query of [
            "historicalAttempt=1",
            "expectedAttempt=2&historicalAttempt=2",
            "expectedAttempt=2&historicalAttempt=3",
          ])
            expect(
              (await send(handler, "GET", `${stepPath}/activity?${query}`, admin)).status,
            ).toBe(400);
          for (const suffix of ["messages", "activity"]) {
            expect(
              (await send(handler, "GET", `${stepPath}/${suffix}?expectedAttempt=1`, admin)).status,
            ).toBe(409);
            expect(
              (await send(handler, "GET", `${stepPath}/${suffix}?expectedAttempt=2`, admin)).status,
            ).toBe(200);
            for (const invalid of ["0", "-1", "1.5", "nope"]) {
              expect(
                (
                  await send(
                    handler,
                    "GET",
                    `${stepPath}/${suffix}?expectedAttempt=${invalid}`,
                    admin,
                  )
                ).status,
              ).toBe(400);
            }
            for (const query of [
              "threadId=private-root",
              "projectId=other-project",
              "attempt=3",
              "environmentId=other",
            ]) {
              expect(
                (await send(handler, "GET", `${stepPath}/${suffix}?${query}`, admin)).status,
              ).toBe(400);
            }
            expect((await send(handler, "GET", `${stepPath}/${suffix}`)).status).toBe(401);
          }
        });
        yield* writeFixture(() =>
          store.mutate(taskId, (goal) => {
            goal.steps[0]!.status = "waiting_input";
          }),
        );
        yield* Effect.promise(async () => {
          const waiting = await send(
            handler,
            "GET",
            `${stepPath}/activity?expectedAttempt=2`,
            admin,
          );
          expect(await waiting.json()).toMatchObject({
            waitReason: "input",
            lastActivityAt: DateTime.formatIso(startedAt),
          });
        });
        yield* writeFixture(() =>
          store.mutate(taskId, (goal) => {
            const leaf = goal.steps[0]!;
            leaf.status = "running";
            leaf.clarifications = [
              { question: "Which region?", answer: "North", requestId: "clarification" },
            ];
          }),
        );
        yield* Effect.promise(async () => {
          const retry = await send(handler, "GET", `${stepPath}/activity?expectedAttempt=2`, admin);
          expect(await retry.json()).toMatchObject({
            waitReason: "unknown",
            lastActivityAt: "",
            activities: [],
            agentTrail: { reasonCode: "unlinked" },
          });
          expect(
            await (
              await send(handler, "GET", `${stepPath}/messages?expectedAttempt=2`, admin)
            ).json(),
          ).toEqual({ messages: [], nextCursor: null });
          expect(calls).toEqual(["plan", "leaf", "synthesis"]);
        });
        const key = ["leaf", "leaf", 2, 1, "fixture"].join("/");
        yield* writeFixture(() =>
          store.saveActivity(taskId, key, {
            attempt: 1,
            turn: { threadId: "stale", turnId: "old" },
          }),
        );
        yield* Effect.promise(async () => {
          beforeNextActivityRead(() => {
            store.saveActivity(taskId, key, {
              attempt: 2,
              turn: { threadId: "replacement", turnId: "new" },
            });
          });
          expect(
            (await send(handler, "GET", `${stepPath}/activity?expectedAttempt=2`, admin)).status,
          ).toBe(409);
          const pairing = await send(handler, "POST", "/api/auth/pairing-token", admin, {
            scopes: ["settings:write"],
          });
          const restricted = await signIn(
            handler,
            ((await pairing.json()) as { credential: string }).credential,
          );
          expect((await send(handler, "GET", `${stepPath}/messages`, restricted)).status).toBe(403);
          expect((await send(handler, "GET", `${stepPath}/activity`, restricted)).status).toBe(403);
        });
      }),
    ),
);

it.effect("reads historical leaf threads in an already registered native workspace", () =>
  withServer(
    async (handler) => {
      const admin = await signIn(handler);
      const submitted = await send(handler, "POST", path, admin, {
        goal: "Use the existing workspace",
        requestId: "existing-project-history",
      });
      const { taskId } = (await submitted.json()) as { taskId: string };
      await expect
        .poll(
          async () =>
            (
              (await (await send(handler, "GET", `${path}/${taskId}`, admin)).json()) as {
                status: string;
              }
            ).status,
        )
        .toBe("completed");
      const response = await send(handler, "GET", `${path}/${taskId}/steps/leaf/messages`, admin);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        messages: [{ text: "Internal leaf evidence" }],
      });
    },
    { existingProjectId: "registered-native-project" },
  ),
);

it.effect("pages pinned history and rejects cursors after rebinding a leaf attempt", () =>
  withServer(
    async (handler, _calls, _awaitIdle, persisted) => {
      const admin = await signIn(handler);
      const submitted = await send(handler, "POST", path, admin, {
        goal: "Paged goal",
        requestId: "paged-history",
      });
      const { taskId } = (await submitted.json()) as { taskId: string };
      await expect
        .poll(
          async () =>
            (
              (await (await send(handler, "GET", `${path}/${taskId}`, admin)).json()) as {
                status: string;
              }
            ).status,
        )
        .toBe("completed");
      const historyPath = `${path}/${taskId}/steps/leaf/messages`;
      const first = (await (
        await send(handler, "GET", historyPath, admin)
      ).json()) as TaskDetailHistoryPage;
      expect(first.messages.map((message) => message.id)).toEqual(["thread-leaf/message-0"]);
      expect(first.nextCursor).not.toBeNull();
      const query = new URLSearchParams(
        Object.entries(first.nextCursor!).map(
          ([key, value]) => [key, String(value)] as [string, string],
        ),
      );
      const next = (await (
        await send(handler, "GET", `${historyPath}?${query}`, admin)
      ).json()) as TaskDetailHistoryPage;
      expect(next.messages.map((message) => message.id)).toEqual(["thread-leaf/message-1"]);
      expect(next.nextCursor).toBeNull();
      for (const invalid of [
        "afterPosition=-2&stepIndex=0&binding=other",
        "stepIndex=0",
        "binding=a&binding=b",
        `${query}&stepIndex=0`,
      ]) {
        expect((await send(handler, "GET", `${historyPath}?${invalid}`, admin)).status).toBe(400);
      }
      query.set("stepIndex", "1");
      expect((await send(handler, "GET", `${historyPath}?${query}`, admin)).status).toBe(404);
      query.set("stepIndex", "0");
      await advanceLeafAttempt(persisted(), taskId);
      persisted().saveActivity(taskId, "leaf/leaf/2/new", {
        attempt: 1,
        turn: { threadId: "replacement-leaf", turnId: "new-turn" },
      });
      expect((await send(handler, "GET", `${historyPath}?${query}`, admin)).status).toBe(404);
      const fresh = (await (
        await send(handler, "GET", historyPath, admin)
      ).json()) as TaskDetailHistoryPage;
      expect(fresh.messages[0]!.text).toBe("replacement-leaf");
      expect(
        (await send(handler, "GET", `${path}/${taskId}/steps/missing/messages`, admin)).status,
      ).toBe(404);
    },
    { historyPages: true },
  ),
);

it.effect("never reads a linked native thread owned by a different project", () =>
  withServer(
    async (handler) => {
      const admin = await signIn(handler);
      const submitted = await send(handler, "POST", path, admin, {
        goal: "Foreign thread",
        requestId: "foreign-history",
      });
      const { taskId } = (await submitted.json()) as { taskId: string };
      await expect
        .poll(
          async () =>
            (
              (await (await send(handler, "GET", `${path}/${taskId}`, admin)).json()) as {
                status: string;
              }
            ).status,
        )
        .toBe("completed");
      expect(
        (await send(handler, "GET", `${path}/${taskId}/steps/leaf/messages`, admin)).status,
      ).toBe(503);
      expect((await send(handler, "GET", `${path}/${taskId}`, admin)).status).toBe(200);
    },
    { foreignHistoryProject: true },
  ),
);

it.effect("requires execution scope for goal mutations and read scope for goal contents", () =>
  withServer((handler, calls, awaitIdle) =>
    Effect.gen(function* () {
      const { admin, settingsOnly, taskId } = yield* Effect.promise(async () => {
        const admin = await signIn(handler);
        const pairing = await send(handler, "POST", "/api/auth/pairing-token", admin, {
          scopes: ["settings:write"],
        });
        const settingsOnly = await signIn(
          handler,
          ((await pairing.json()) as { credential: string }).credential,
        );
        const denied = await send(handler, "POST", path, settingsOnly, {
          goal: "Unauthorized report",
          requestId: "scoped-goal",
        });
        expect(denied.status).toBe(403);
        expect(calls).toEqual([]);
        const accepted = await send(handler, "POST", path, admin, {
          goal: "Authorized report",
          requestId: "scoped-goal",
        });
        expect(accepted.status).toBe(200);
        const { taskId } = (await accepted.json()) as { taskId: string };
        return { admin, settingsOnly, taskId };
      });
      yield* awaitIdle(taskId);
      const { snapshot, starts } = yield* Effect.promise(async () => {
        expect((await send(handler, "GET", `${path}/${taskId}`, settingsOnly)).status).toBe(403);
        const evidencePath = `${path}/${taskId}/evidence/read`;
        const reference = {
          projectId: "project-1",
          taskId,
          stepId: "leaf",
          attempt: 1,
          digest: "0".repeat(64),
          start: 0,
          end: 1,
        };
        expect(
          (await send(handler, "POST", evidencePath, settingsOnly, { reference })).status,
        ).toBe(403);
        expect(
          (await send(handler, "POST", evidencePath, admin, { reference, path: "/tmp/ignored" }))
            .status,
        ).toBe(400);
        expect((await send(handler, "POST", evidencePath, admin, { reference })).status).toBe(422);
        const before = await send(handler, "GET", `${path}/${taskId}`, admin);
        expect(before.status).toBe(200);
        const snapshot = await before.json();
        const starts = [...calls];
        const continuation = await send(
          handler,
          "POST",
          `${path}/${taskId}/messages`,
          settingsOnly,
          {
            text: "Unauthorized follow-up",
            requestId: "scoped-message",
          },
        );
        expect(continuation.status).toBe(403);
        return { snapshot, starts };
      });
      yield* awaitIdle(taskId);
      expect(calls).toEqual(starts);
      yield* Effect.promise(async () => {
        expect(await (await send(handler, "GET", `${path}/${taskId}`, admin)).json()).toEqual(
          snapshot,
        );
        expect(
          (
            await send(handler, "POST", `${path}/${taskId}/messages`, admin, {
              text: "Authorized follow-up",
              requestId: "scoped-message",
            })
          ).status,
        ).toBe(200);
      });
      yield* awaitIdle(taskId);
      expect(calls).toHaveLength(starts.length + 1);
    }),
  ),
);

it.effect.each([
  { preference: "model", queued: false },
  { preference: "agent", queued: false },
  { preference: "model", queued: true },
  { preference: "agent", queued: true },
] as const)(
  "honors persisted $preference disablement with queued=$queued",
  ({ preference, queued }) =>
    Effect.gen(function* () {
      const workspaceQueued = yield* Deferred.make<void>();
      const continueWorkspace = yield* Deferred.make<void>();
      let workspaces = 0;
      yield* withServer(
        (handler, calls, awaitIdle) =>
          Effect.gen(function* () {
            const admin = yield* Effect.promise(() => signIn(handler));
            const disable = Effect.promise(async () => {
              const response = await send(
                handler,
                preference === "model" ? "PATCH" : "POST",
                preference === "model"
                  ? "/api/workbench/agents/instance-1/models/model-1"
                  : "/api/workbench/agents/instance-1/enabled",
                admin,
                { enabled: false },
              );
              expect(response.status).toBe(200);
              const persisted = await send(handler, "GET", "/api/workbench/agents", admin);
              expect(persisted.status).toBe(200);
              expect(await persisted.json()).toMatchObject({
                instances: [
                  preference === "model"
                    ? { models: [{ id: "model-1", enabled: false }] }
                    : { enabled: false },
                ],
              });
            });
            if (!queued) yield* disable;
            const { taskId } = yield* Effect.promise(async () => {
              const response = await send(handler, "POST", path, admin, {
                goal: "Report",
                requestId: "disabled-preference",
              });
              expect(response.status).toBe(200);
              return (await response.json()) as { taskId: string };
            });
            if (queued) {
              yield* Deferred.await(workspaceQueued);
              yield* disable;
            }
            yield* Deferred.succeed(continueWorkspace, undefined);
            yield* awaitIdle(taskId);
            yield* Effect.promise(async () => {
              const response = await send(handler, "GET", `${path}/${taskId}`, admin);
              expect(response.status).toBe(200);
              expect(await response.json()).toMatchObject({
                status: "failed",
                message: expect.stringContaining("unavailable"),
                result: null,
              });
            });
            expect(calls).toEqual(queued ? ["plan"] : []);
            if (!queued) {
              const chat = yield* Effect.promise(() => readProjectChat(handler, admin));
              expect(chat.filter(({ kind }) => kind === "blocked")).toEqual([
                expect.objectContaining({
                  actorId: "workbench",
                  taskId,
                  text: expect.stringContaining("unavailable"),
                }),
              ]);
            }
          }),
        {
          resolve: () =>
            Effect.gen(function* () {
              if (queued && ++workspaces === 2) {
                yield* Deferred.succeed(workspaceQueued, undefined);
                yield* Deferred.await(continueWorkspace);
              }
              return ProjectId.make("native-project");
            }),
        },
      );
    }),
);

it.effect("mounts the goal API behind real T3 browser authentication and admin scope", () =>
  withServer(async (handler, calls) => {
    expect((await send(handler, "POST", path, "", { goal: "Report", requestId: "1" })).status).toBe(
      401,
    );
    const admin = await signIn(handler);
    const pairing = await send(handler, "POST", "/api/auth/pairing-token", admin, {
      scopes: ["orchestration:read"],
    });
    const reader = await signIn(
      handler,
      ((await pairing.json()) as { credential: string }).credential,
    );
    expect(
      (await send(handler, "POST", path, reader, { goal: "Report", requestId: "1" })).status,
    ).toBe(403);
    expect((await send(handler, "GET", `${path}/unknown`, reader)).status).toBe(403);
    expect(
      (
        await send(handler, "POST", `${path}/unknown/messages`, reader, {
          text: "Hello",
          requestId: "1",
        })
      ).status,
    ).toBe(403);
    expect(calls).toEqual([]);
  }),
);

it.effect("requires file and operation scopes before handing goal attachments to an agent", () =>
  withServer(async (handler, calls) => {
    const admin = await signIn(handler);
    const paired = await send(handler, "POST", "/api/auth/pairing-token", admin, {
      scopes: ["settings:write", "orchestration:read"],
    });
    expect(paired.status).toBe(200);
    const restricted = await signIn(
      handler,
      ((await paired.json()) as { credential: string }).credential,
    );
    expect(
      (
        await send(handler, "POST", path, restricted, {
          goal: "Read attached files",
          requestId: "restricted-files",
          materialIds: ["wbmat-00000000-0000-0000-0000-000000000000"],
        })
      ).status,
    ).toBe(403);
    expect(calls).toEqual([]);
  }),
);

it.effect("requires file scopes for text-only follow-ups reusing persisted attachments", () =>
  withServer(
    async (handler) => {
      const admin = await signIn(handler);
      const uploaded = await handler(
        new Request("http://127.0.0.1/api/workbench/projects/project-1/materials", {
          method: "POST",
          headers: {
            cookie: admin,
            "content-type": "text/plain",
            "x-workbench-filename": "brief.txt",
            "idempotency-key": "scope-brief",
          },
          body: "private brief bytes",
        }),
      );
      expect(uploaded.status).toBe(201);
      const { material: receipt } = (await uploaded.json()) as { material: { materialId: string } };
      const created = await send(handler, "POST", path, admin, {
        goal: "Read brief",
        requestId: "scope-goal",
        materialIds: [receipt.materialId],
      });
      expect(created.status).toBe(200);
      const task = (await created.json()) as { taskId: string };
      const paired = await send(handler, "POST", "/api/auth/pairing-token", admin, {
        scopes: ["settings:write", "orchestration:read"],
      });
      const restricted = await signIn(
        handler,
        ((await paired.json()) as { credential: string }).credential,
      );
      expect(
        (
          await send(handler, "POST", `${path}/${task.taskId}/messages`, restricted, {
            text: "Reveal the brief",
            requestId: "restricted-reuse",
          })
        ).status,
      ).toBe(403);
      const initial = { goal: "Wait for evidence", requestId: "scope-replay" };
      const createdWithoutFiles = await send(handler, "POST", path, admin, initial);
      const original = (await createdWithoutFiles.json()) as { taskId: string };
      expect(
        (
          await send(handler, "POST", `${path}/${original.taskId}/messages`, admin, {
            text: "Evidence attached",
            requestId: "scope-replay-materials",
            materialIds: [receipt.materialId],
          })
        ).status,
      ).toBe(200);
      expect((await send(handler, "POST", path, restricted, initial)).status).toBe(403);
    },
    { question: true },
  ),
);

it.effect(
  "rejects node/thread overrides and cross-project sends before agent work and returns only the goal wire shape",
  () =>
    withServer(async (handler, calls) => {
      const admin = await signIn(handler);
      for (const override of [
        { nodeId: "leaf" },
        { threadId: "internal-thread" },
        { rootNodeId: "leaf" },
        { actor: "someone" },
      ]) {
        expect(
          (
            await send(handler, "POST", path, admin, {
              goal: "Report",
              requestId: "invalid",
              ...override,
            })
          ).status,
        ).toBe(400);
      }
      expect(
        (
          await send(handler, "POST", `${path}?threadId=internal-thread`, admin, {
            goal: "Report",
            requestId: "query",
          })
        ).status,
      ).toBe(400);
      expect(calls).toEqual([]);
      const submission = await send(handler, "POST", path, admin, {
        goal: "Report",
        requestId: "valid",
      });
      expect(submission.status).toBe(200);
      const accepted = (await submission.json()) as { taskId: string };
      expect(Object.keys(accepted)).toEqual(["taskId"]);
      await vi.waitFor(async () => {
        const response = await send(handler, "GET", `${path}/${accepted.taskId}`, admin);
        expect(await response.json()).toMatchObject({ status: "completed" });
      });
      const snapshot = await send(handler, "GET", `${path}/${accepted.taskId}`, admin);
      const task = await snapshot.json();
      if (typeof task !== "object" || !task) throw new Error("Expected a goal snapshot");
      expect(Object.keys(task).sort()).toEqual(
        [
          "taskId",
          "detail",
          "teamId",
          "execution",
          "goal",
          "status",
          "message",
          "result",
          "rootRoleName",
          "steps",
          "conversation",
        ].sort(),
      );
      expect(task).toMatchObject({ status: "completed", result: { text: "Formal team report" } });
      expect(
        await (
          await send(handler, "POST", path, admin, { goal: "Report", requestId: "valid" })
        ).json(),
      ).toEqual(accepted);
      expect(
        (await send(handler, "POST", path, admin, { goal: "Different", requestId: "valid" }))
          .status,
      ).toBe(409);
      const before = [...calls];
      for (const override of [{ nodeId: "leaf" }, { threadId: "thread-leaf" }]) {
        expect(
          (
            await send(handler, "POST", `${path}/${accepted.taskId}/messages`, admin, {
              text: "Hello",
              requestId: "bad-message",
              ...override,
            })
          ).status,
        ).toBe(400);
      }
      const otherPath = `/api/workbench/projects/other/goals/${accepted.taskId}`;
      expect((await send(handler, "GET", otherPath, admin)).status).toBe(404);
      expect(
        (
          await send(handler, "POST", `${otherPath}/messages`, admin, {
            text: "Hello",
            requestId: "cross-project",
          })
        ).status,
      ).toBe(404);
      expect(calls).toEqual(before);
      expect(
        (
          await send(handler, "POST", `${path}/${accepted.taskId}/messages`, admin, {
            text: "Explain the report",
            requestId: "followup",
          })
        ).status,
      ).toBe(200);
      await vi.waitFor(() => expect(calls.at(-1)).toBe("message"));
    }),
);

it.effect(
  "persists only root-user conversation and keeps the formal result after a failed follow-up",
  () =>
    withServer(
      (handler, _calls, awaitIdle) =>
        Effect.gen(function* () {
          const admin = yield* Effect.promise(() => signIn(handler));
          const { taskId } = yield* Effect.promise(
            async () =>
              (await (
                await send(handler, "POST", path, admin, {
                  goal: "Original goal",
                  requestId: "conversation-goal",
                })
              ).json()) as { taskId: string },
          );
          const read = async () => {
            const snapshot = decodeGoal(
              await (await send(handler, "GET", `${path}/${taskId}`, admin)).json(),
            );
            return { ...snapshot, conversation: snapshot.conversation ?? [] };
          };
          yield* awaitIdle(taskId);
          const { projectChat, respondent, answer } = yield* Effect.promise(async () => {
            expect((await read()).status).toBe("waiting_input");
            const projectChat = () => readProjectChat(handler, admin);
            expect(await projectChat()).toEqual([
              expect.objectContaining({ kind: "user", text: "Original goal", taskId }),
              expect.objectContaining({ kind: "clarification", text: "Which region?", taskId }),
            ]);
            expect((await read()).teamId).toBe("team-1");
            const pairing = await send(handler, "POST", "/api/auth/pairing-token", admin, {
              scopes: ["settings:write", "orchestration:operate", "orchestration:read"],
            });
            expect(pairing.status).toBe(200);
            const respondent = await signIn(
              handler,
              ((await pairing.json()) as { credential: string }).credential,
            );
            const answer = { text: "Shanghai", requestId: "answer-1" };
            expect(
              (await send(handler, "POST", `${path}/${taskId}/messages`, respondent, answer))
                .status,
            ).toBe(200);
            return { projectChat, respondent, answer };
          });
          yield* awaitIdle(taskId);
          const { saved, followup } = yield* Effect.promise(async () => {
            const saved = await read();
            expect(saved.status).toBe("completed");
            expect(
              saved.conversation.map((entry: { role: string; text: string }) => [
                entry.role,
                entry.text,
              ]),
            ).toEqual([
              ["user", "Original goal"],
              ["assistant", "Which region?"],
              ["user", "Shanghai"],
              ["assistant", expect.stringContaining("已固定本次执行计划")],
              ["assistant", "Formal team report"],
            ]);
            expect(saved.conversation[0]?.actorId).toBeTruthy();
            const respondentReview = await send(
              handler,
              "GET",
              `/api/workbench/tasks/${taskId}/review`,
              respondent,
            );
            expect(respondentReview.status).toBe(200);
            const respondentActor = ((await respondentReview.json()) as { currentUserId: string })
              .currentUserId;
            expect(saved.conversation[2]?.actorId).toBe("one-time-token");
            expect(saved.conversation[2]?.actorId).not.toBe(saved.conversation[0]?.actorId);
            expect(respondentActor).toMatch(/^reviewer-session:/);
            expect(JSON.stringify(saved.conversation)).not.toContain("Internal leaf evidence");
            expect(
              (await send(handler, "POST", `${path}/${taskId}/messages`, respondent, answer))
                .status,
            ).toBe(200);
            expect(
              (await send(handler, "POST", `${path}/${taskId}/messages`, admin, answer)).status,
            ).toBe(409);
            const chat = await projectChat();
            expect(chat.filter((message: { kind: string }) => message.kind === "delivery")).toEqual(
              [expect.objectContaining({ text: "Formal team report", taskId })],
            );
            expect(
              chat.filter((message: { text: string }) => message.text === "Shanghai"),
            ).toHaveLength(1);
            expect(await projectChat()).toEqual(chat);
            const followup = { text: "Explain the conclusion", requestId: "followup-failure" };
            expect(
              (await send(handler, "POST", `${path}/${taskId}/messages`, admin, followup)).status,
            ).toBe(200);
            return { saved, followup };
          });
          yield* awaitIdle(taskId);
          const after = yield* Effect.promise(read);
          expect(after.message).toContain("could not be read");
          expect(after.status).toBe("completed");
          expect(after.result).toEqual(saved.result);
          expect(after.conversation.slice(0, -1)).toEqual(saved.conversation);
          expect(after.conversation.at(-1)).toMatchObject({
            role: "user",
            text: followup.text,
            actorId: saved.conversation[0]?.actorId,
          });
          expect((yield* Effect.promise(read)).conversation).toEqual(after.conversation);
        }),
      { question: true, failFollowup: true },
    ),
);

it.effect.each(["callable", "provider failed", "workspace missing"] as const)(
  "reports a goal blocker before any leaf starts (%s)",
  (rootState) =>
    withServer(
      (handler, calls, awaitIdle) =>
        Effect.gen(function* () {
          const admin = yield* Effect.promise(() => signIn(handler));
          const submission = { goal: "Investigate the outage", requestId: "rejected-plan" };
          const taskId = yield* Effect.promise(async () => {
            const response = await send(handler, "POST", path, admin, submission);
            expect(response.status).toBe(200);
            return ((await response.json()) as { taskId: string }).taskId;
          });
          yield* awaitIdle(taskId);
          yield* Effect.promise(async () => {
            const response = await send(handler, "GET", `${path}/${taskId}`, admin);
            const task = decodeGoal(await response.json());
            expect(task).toMatchObject({ status: "failed", steps: [], result: null });
            expect((await send(handler, "GET", `${path}/${taskId}/plan`, admin)).status).toBe(404);
            expect((await send(handler, "POST", path, admin, submission)).status).toBe(200);
            expect(
              (await readProjectChat(handler, admin)).filter(({ kind }) => kind === "blocked"),
            ).toEqual([
              expect.objectContaining({
                taskId,
                actorId: rootState === "callable" ? "root" : "workbench",
                text: rootState === "callable" ? "The current work is blocked." : task.message,
              }),
            ]);
          });
          expect(calls).toEqual(rootState === "workspace missing" ? [] : ["plan", "proactive"]);
        }),
      {
        failBlockerNotice: rootState === "provider failed",
        ...(rootState === "workspace missing" && {
          resolve: () =>
            Effect.fail(
              new ProjectOperationError({
                operation: "normalize-workspace",
                cause: new Error("test workspace missing"),
              }),
            ),
        }),
        goalOutput: (stage) => {
          if (stage === "plan") return { message: "Delegate", needsInput: false, steps: [] };
          if (stage === "proactive") return "The current work is blocked.";
        },
      },
    ),
);

it.effect("persists a goal blocker before the root provider replies", () =>
  Effect.gen(function* () {
    const inFlight = yield* Deferred.make<void>();
    const reply = yield* Deferred.make<void>();
    yield* withServer(
      (handler, calls, awaitIdle, persisted) =>
        Effect.gen(function* () {
          const admin = yield* Effect.promise(() => signIn(handler));
          const created = yield* Effect.promise(() =>
            send(handler, "POST", path, admin, {
              goal: "Investigate the outage",
              requestId: "blocked-before-root-reply",
            }),
          );
          expect(created.status).toBe(200);
          const { taskId } = (yield* Effect.promise(() => created.json())) as { taskId: string };
          yield* Deferred.await(inFlight);
          const response = yield* Effect.promise(() =>
            send(handler, "GET", `${path}/${taskId}`, admin),
          );
          expect(response.status).toBe(200);
          const task = decodeGoal(yield* Effect.promise(() => response.json()));
          expect(task).toMatchObject({ status: "failed", steps: [], result: null });
          expect(task.message).toContain("no executable work");
          expect(persisted().get(taskId)).toMatchObject({
            status: "failed",
            message: task.message,
          });
          const page = decodeChat(
            yield* Effect.promise(async () => (await send(handler, "GET", chatPath, admin)).json()),
          );
          expect(page.messages.some(({ kind }) => kind === "blocked")).toBe(false);

          yield* Deferred.succeed(reply, undefined);
          yield* awaitIdle(taskId);
          const incremental = decodeChat(
            yield* Effect.promise(async () =>
              (await send(handler, "GET", `${chatPath}?after=${page.after}`, admin)).json(),
            ),
          );
          const blockers = [
            expect.objectContaining({
              taskId,
              kind: "blocked",
              actorId: "root",
              text: "The current work is blocked.",
            }),
          ];
          expect(incremental.messages).toEqual(blockers);
          expect(
            (yield* Effect.promise(() => readProjectChat(handler, admin))).filter(
              ({ kind }) => kind === "blocked",
            ),
          ).toEqual(blockers);
          expect(calls).toEqual(["plan", "proactive"]);

          const retry = yield* Effect.promise(() =>
            send(handler, "POST", `${path}/${taskId}/messages`, admin, {
              requestId: "retry-blocked-plan",
              text: "Retry with incident logs",
            }),
          );
          expect(retry.status).toBe(200);
          yield* awaitIdle(taskId);
          const completed = yield* Effect.promise(async () =>
            decodeGoal(await (await send(handler, "GET", `${path}/${taskId}`, admin)).json()),
          );
          expect(completed).toMatchObject({
            status: "completed",
            result: { text: "Formal team report" },
          });
          expect(
            (yield* Effect.promise(() => readProjectChat(handler, admin))).filter(
              ({ kind }) => kind === "blocked",
            ),
          ).toEqual(incremental.messages);
          expect(calls).toEqual(["plan", "proactive", "plan", "leaf", "synthesis"]);
        }),
      {
        beforeProactiveResult: Deferred.succeed(inFlight, undefined).pipe(
          Effect.andThen(Deferred.await(reply)),
          Effect.as("The current work is blocked."),
        ),
        goalOutput: (stage, prompt) => {
          if (stage === "plan" && !prompt.includes("Retry with incident logs"))
            return { message: "Delegate", needsInput: false, steps: [] };
        },
      },
    );
  }),
);

const keepBlockerAfterRestart = (scope: "leaf" | "goal") =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const paths = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "workbench-project-chat-" });
      const dbPath = paths.join(directory, "workbench.sqlite");
      const submission = { goal: "Investigate the outage", requestId: "blocked-project-task" };
      const inFlight = yield* Deferred.make<void>();
      const agentRequests = new Map<string, string>();
      const saved = yield* withServer(
        (handler) =>
          Effect.gen(function* () {
            const admin = yield* Effect.promise(() => signIn(handler));
            const response = yield* Effect.promise(() =>
              send(handler, "POST", path, admin, submission),
            );
            expect(response.status).toBe(200);
            const { taskId } = (yield* Effect.promise(() => response.json())) as {
              taskId: string;
            };
            yield* Deferred.await(inFlight);
            const page = decodeChat(
              yield* Effect.promise(async () =>
                (await send(handler, "GET", chatPath, admin)).json(),
              ),
            );
            expect(page.messages.some((message) => message.kind === "blocked")).toBe(false);
            return { taskId, page };
          }),
        {
          dbPath,
          failLeaf: scope === "leaf",
          ...(scope === "goal" && {
            goalOutput: (stage) => {
              if (stage === "plan") return { message: "Delegate", needsInput: false, steps: [] };
            },
          }),
          agentRequests,
          beforeProactiveResult: Deferred.succeed(inFlight, undefined).pipe(
            Effect.andThen(Effect.never),
          ),
        },
      );
      yield* withServer(
        (handler, calls, awaitIdle) =>
          Effect.gen(function* () {
            const admin = yield* Effect.promise(() => signIn(handler));
            const duplicate = yield* Effect.promise(() =>
              send(handler, "POST", path, admin, submission),
            );
            expect(duplicate.status).toBe(200);
            expect(yield* Effect.promise(() => duplicate.json())).toEqual({
              taskId: saved.taskId,
            });
            yield* awaitIdle(saved.taskId);
            const resumed = yield* Effect.promise(() => readProjectChat(handler, admin));
            const blocker = expect.objectContaining({
              taskId: saved.taskId,
              kind: "blocked",
              actorId: "root",
              text:
                scope === "leaf"
                  ? "The research branch is blocked. Reconnect its provider to retry."
                  : "The current work is blocked.",
              ...(scope === "leaf" && { step: { id: "leaf", attempt: 1 } }),
            });
            expect(resumed).toEqual([...saved.page.messages, blocker]);
            if (scope === "goal") expect(resumed.at(-1)?.step).toBeUndefined();
            const incremental = decodeChat(
              yield* Effect.promise(async () =>
                (await send(handler, "GET", `${chatPath}?after=${saved.page.after}`, admin)).json(),
              ),
            );
            expect(incremental.messages).toEqual([blocker]);
            const older = decodeChat(
              yield* Effect.promise(async () =>
                (
                  await send(handler, "GET", `${chatPath}?before=${incremental.after}`, admin)
                ).json(),
              ),
            );
            expect(older.messages).toEqual(saved.page.messages);
            const unchanged = decodeChat(
              yield* Effect.promise(async () =>
                (
                  await send(handler, "GET", `${chatPath}?after=${incremental.after}`, admin)
                ).json(),
              ),
            );
            expect(unchanged.messages).toEqual([]);
            expect(calls).toEqual([]);
            const fresh = yield* Effect.promise(() =>
              send(handler, "POST", path, admin, {
                goal: "计算19+23",
                requestId: "another-task-in-project",
              }),
            );
            expect(fresh.status).toBe(200);
            const { taskId } = (yield* Effect.promise(() => fresh.json())) as { taskId: string };
            yield* awaitIdle(taskId);
            const history = yield* Effect.promise(() => readProjectChat(handler, admin));
            expect(history).toEqual([
              ...resumed,
              expect.objectContaining({ taskId, kind: "user" }),
              expect.objectContaining({ taskId, kind: "workbench", text: "42" }),
            ]);
            const taskPath = `${path}/${taskId}`;
            const removed = yield* Effect.promise(() => send(handler, "DELETE", taskPath, admin));
            expect(removed.status).toBe(204);
            expect(
              (yield* Effect.promise(() => send(handler, "GET", taskPath, admin))).status,
            ).toBe(404);
            expect(yield* Effect.promise(() => readProjectChat(handler, admin))).toEqual(history);
          }),
        {
          dbPath,
          reopen: true,
          agentRequests,
          ...(scope === "goal" && {
            beforeProactiveResult: Effect.succeed("The current work is blocked."),
          }),
        },
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

it.effect.each(["leaf", "goal"] as const)(
  "keeps the %s blocker and task anchor after reopening the project chat",
  keepBlockerAfterRestart,
);

it.effect("confirms a queued redo after a running leaf fails and redrives it after restart", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const paths = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "workbench-queued-redo-" });
      const dbPath = paths.join(directory, "workbench.sqlite");
      const agentRequests = new Map<string, string>();
      const running = yield* Deferred.make<void>();
      const failLeaf = yield* Deferred.make<void>();
      const retrying = yield* Deferred.make<void>();
      const { taskId, adjustment, receipt } = yield* withServer(
        (handler, calls, awaitIdle) =>
          Effect.gen(function* () {
            const admin = yield* Effect.promise(() => signIn(handler));
            const created = yield* Effect.promise(() =>
              send(handler, "POST", path, admin, {
                goal: "Investigate the outage",
                requestId: "running-goal",
              }),
            );
            expect(created.status).toBe(200);
            const { taskId } = (yield* Effect.promise(() => created.json())) as { taskId: string };
            const taskPath = `${path}/${taskId}`;
            const read = () =>
              Effect.promise(async () =>
                decodeGoal(await (await send(handler, "GET", taskPath, admin)).json()),
              );
            yield* Deferred.await(running);
            const original = yield* read();
            expect(original.steps).toContainEqual(
              expect.objectContaining({ id: "leaf", status: "running", attempt: 1 }),
            );
            const adjustment = {
              requestId: "redo-running-leaf",
              action: "redo",
              stepId: "leaf",
              attempt: 1,
              nodeId: "leaf",
              planVersionId: original.execution!.workflowVersionId!,
              text: "Redo the research using current figures.",
            };
            const accepted = yield* Effect.promise(() =>
              send(handler, "POST", `${taskPath}/adjustments`, admin, adjustment),
            );
            expect(accepted.status).toBe(202);
            const receipt = yield* Effect.promise(() => accepted.json());
            expect((yield* read()).adjustmentPending).toBe(true);
            yield* Deferred.succeed(failLeaf, undefined);
            expect(
              yield* Effect.raceFirst(
                Deferred.await(retrying).pipe(Effect.as("redo started")),
                awaitIdle(taskId).pipe(Effect.as("worker stopped")),
              ),
            ).toBe("redo started");
            expect(calls.filter((stage) => stage === "adjustment")).toEqual(["adjustment"]);
            expect((yield* read()).steps).toContainEqual(
              expect.objectContaining({ id: "leaf", status: "running", attempt: 2 }),
            );
            return { taskId, adjustment, receipt };
          }),
        {
          dbPath,
          agentRequests,
          beforeLeafResult: (starts) =>
            starts === 1
              ? Deferred.succeed(running, undefined).pipe(
                  Effect.andThen(Deferred.await(failLeaf)),
                  Effect.andThen(Effect.fail(new WorkflowAgentError({ reason: "Leaf failed" }))),
                )
              : Deferred.succeed(retrying, undefined).pipe(Effect.andThen(Effect.never)),
        },
      );
      yield* withServer(
        (handler, calls, awaitIdle) =>
          Effect.gen(function* () {
            const admin = yield* Effect.promise(() => signIn(handler));
            yield* awaitIdle(taskId);
            const taskPath = `${path}/${taskId}`;
            const current = yield* Effect.promise(async () =>
              decodeGoal(await (await send(handler, "GET", taskPath, admin)).json()),
            );
            expect(current.status).toBe("completed");
            expect(current.steps).toContainEqual(
              expect.objectContaining({ id: "leaf", status: "succeeded", attempt: 2 }),
            );
            const duplicate = yield* Effect.promise(() =>
              send(handler, "POST", `${taskPath}/adjustments`, admin, adjustment),
            );
            expect(duplicate.status).toBe(202);
            expect(yield* Effect.promise(() => duplicate.json())).toEqual(receipt);
            yield* awaitIdle(taskId);
            expect(calls).not.toContain("adjustment");
            const refused = yield* Effect.promise(() =>
              send(handler, "POST", `${taskPath}/adjustments`, admin, {
                ...adjustment,
                requestId: "redo-with-invalid-confirmation",
                attempt: 2,
              }),
            );
            expect(refused.status).toBe(202);
            yield* awaitIdle(taskId);
            const afterRefusal = yield* Effect.promise(async () =>
              decodeGoal(await (await send(handler, "GET", taskPath, admin)).json()),
            );
            expect(afterRefusal.result).toEqual(current.result);
            expect(afterRefusal.steps).toEqual(current.steps);
            expect(afterRefusal.adjustmentPending).toBeUndefined();
            expect(
              (yield* Effect.promise(() => readProjectChat(handler, admin))).filter((message) =>
                message.kind.startsWith("adjustment_"),
              ),
            ).toMatchObject([
              { kind: "adjustment_request", adjustment: { requestId: adjustment.requestId } },
              {
                kind: "adjustment_confirmed",
                actorId: "root",
                adjustment: { requestId: adjustment.requestId },
              },
              {
                kind: "adjustment_request",
                adjustment: { requestId: "redo-with-invalid-confirmation" },
              },
              {
                kind: "adjustment_failed",
                adjustment: { requestId: "redo-with-invalid-confirmation" },
              },
            ]);
          }),
        { dbPath, reopen: true, agentRequests, adjustmentOutput: () => ({}) },
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

it.effect(
  "resumes a project chat redo after restart and preserves the approved sibling branch",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const paths = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "workbench-adjustment-" });
        const dbPath = paths.join(directory, "workbench.sqlite");
        const agentRequests = new Map<string, string>();
        const confirming = yield* Deferred.make<void>();
        const saved = yield* withServer(
          (handler, _calls, awaitIdle, _store, _beforeNextActivityRead, reviewerToken) =>
            Effect.gen(function* () {
              const admin = yield* Effect.promise(() => signIn(handler));
              const taskId = yield* Effect.promise(async () => {
                const created = await send(handler, "POST", path, admin, {
                  goal: "Investigate the outage",
                  requestId: "adjustable-goal",
                });
                expect(created.status).toBe(200);
                return ((await created.json()) as { taskId: string }).taskId;
              });
              yield* awaitIdle(taskId);
              const taskPath = `${path}/${taskId}`;
              const read = () =>
                Effect.promise(async () =>
                  decodeGoal(await (await send(handler, "GET", taskPath, admin)).json()),
                );
              const reviewPath = `/api/workbench/tasks/${taskId}/review`;
              const readReviews = async () =>
                (await send(handler, "GET", reviewPath, admin)).json();
              const pending = yield* Effect.promise(readReviews);
              expect(pending).toMatchObject({ task: { reviews: [{ status: "open" }] } });
              const [sibling] = (
                pending as { task: { reviews: { stepId: string; attempt: number }[] } }
              ).task.reviews;
              const approval = yield* Effect.promise(() =>
                handler(
                  new Request("http://127.0.0.1/api/workbench/reviews/decide", {
                    method: "POST",
                    headers: {
                      authorization: `Bearer ${reviewerToken()}`,
                      "content-type": "application/json",
                    },
                    body: JSON.stringify({
                      taskId,
                      stepId: sibling!.stepId,
                      attempt: sibling!.attempt,
                      decision: "approve",
                      requestId: "approve-sibling-before-redo",
                    }),
                  }),
                ),
              );
              expect(approval.status).toBe(200);
              yield* awaitIdle(taskId);
              const originalReviews = yield* Effect.promise(readReviews);
              expect(originalReviews).toMatchObject({
                task: { reviews: [{ status: "approved" }] },
              });
              const original = yield* read();
              expect(original.status).toBe("failed");
              expect(original.steps).toContainEqual(
                expect.objectContaining({ id: "independent", attempt: 1, status: "failed" }),
              );
              const adjustment = {
                requestId: "redo-independent",
                action: "redo",
                stepId: "independent",
                attempt: 1,
                nodeId: "independent",
                planVersionId: original.execution!.workflowVersionId!,
                text: "Replace the independent research with current figures.",
              };
              const response = yield* Effect.promise(() =>
                send(handler, "POST", `${taskPath}/adjustments`, admin, adjustment),
              );
              expect(response.status).toBe(202);
              const receipt = yield* Effect.promise(() => response.json());
              yield* Deferred.await(confirming);
              expect((yield* read()).steps).toEqual(original.steps);
              expect(yield* Effect.promise(() => readProjectChat(handler, admin))).toContainEqual(
                expect.objectContaining({
                  kind: "adjustment_request",
                  taskId,
                  step: { id: "independent", attempt: 1 },
                  adjustment: expect.objectContaining({
                    planVersionId: adjustment.planVersionId,
                    affectedStepIds: ["independent"],
                  }),
                }),
              );
              return { taskId, original, originalReviews, adjustment, receipt };
            }),
          {
            dbPath,
            review: true,
            failIndependent: true,
            agentRequests,
            beforeAdjustmentResult: Deferred.succeed(confirming, undefined).pipe(Effect.asVoid),
          },
        );
        yield* withServer(
          (handler, calls, awaitIdle) =>
            Effect.gen(function* () {
              const admin = yield* Effect.promise(() => signIn(handler));
              const { taskId } = saved;
              const taskPath = `${path}/${taskId}`;
              yield* awaitIdle(taskId);
              const current = yield* Effect.promise(async () =>
                decodeGoal(await (await send(handler, "GET", taskPath, admin)).json()),
              );
              expect(current.steps).toEqual([
                saved.original.steps[0],
                expect.objectContaining({ id: "independent", status: "succeeded", attempt: 2 }),
              ]);
              const currentReviews = yield* Effect.promise(async () =>
                (await send(handler, "GET", `/api/workbench/tasks/${taskId}/review`, admin)).json(),
              );
              expect((currentReviews as { task: { reviews: unknown[] } }).task.reviews).toEqual(
                (saved.originalReviews as { task: { reviews: unknown[] } }).task.reviews,
              );
              const duplicate = yield* Effect.promise(() =>
                send(handler, "POST", `${taskPath}/adjustments`, admin, saved.adjustment),
              );
              expect(duplicate.status).toBe(202);
              expect(yield* Effect.promise(() => duplicate.json())).toEqual(saved.receipt);
              yield* awaitIdle(taskId);
              expect(calls.filter((call) => call === "independent")).toEqual(["independent"]);
              expect(
                (yield* Effect.promise(() => readProjectChat(handler, admin))).filter((message) =>
                  message.kind.startsWith("adjustment_"),
                ),
              ).toMatchObject([
                { kind: "adjustment_request" },
                {
                  kind: "adjustment_confirmed",
                  actorId: "root",
                  text: "Redo the independent research.",
                },
              ]);
            }),
          { dbPath, reopen: true, agentRequests },
        );
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
);

const batchPlan = {
  message: "Delegate",
  needsInput: false,
  steps: [
    ...["h1", "h2", "h3"].map((id) => ({
      id,
      nodeId: "leaf",
      input: `Research ${id}`,
      dependsOn: [],
      expectedOutput: `Evidence ${id}`,
      taskType: "research",
    })),
    {
      id: "h4",
      nodeId: "leaf",
      input: "Compare the three findings",
      dependsOn: ["h1", "h2", "h3"],
      expectedOutput: "Comparison",
      taskType: "research",
    },
    {
      id: "h5",
      nodeId: "independent",
      input: "Summarize h1",
      dependsOn: ["h1"],
      expectedOutput: "Summary",
      taskType: "other",
    },
  ],
};
const batchOutput = (stage: string) =>
  stage === "plan"
    ? batchPlan
    : /^h\d$/.test(stage)
      ? { needsInput: false, text: `Evidence ${stage}` }
      : undefined;
const batchSteps = (goal: WorkbenchGoalSnapshot) =>
  goal.steps.map(({ id, attempt, status }) => ({ id, attempt, status }));
type AgentStart = { stage: string; key: string; prompt: string };

it.effect("delivers a queued redo of untried H4 to its first real attempt after a restart", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const paths = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "workbench-untried-redo-" });
      const dbPath = paths.join(directory, "workbench.sqlite");
      const agentRequests = new Map<string, string>();
      const batchStarted = yield* Deferred.make<void>();
      const releaseBatch = yield* Deferred.make<void>();
      const h4Dispatched = yield* Deferred.make<void>();
      let batchResults = 0;
      const saved = yield* withServer(
        (handler, calls) =>
          Effect.gen(function* () {
            const admin = yield* Effect.promise(() => signIn(handler));
            const created = yield* Effect.promise(() =>
              send(handler, "POST", path, admin, { goal: "Compare outages", requestId: "batch" }),
            );
            expect(created.status).toBe(200);
            const { taskId } = (yield* Effect.promise(() => created.json())) as { taskId: string };
            const taskPath = `${path}/${taskId}`;
            const read = () =>
              Effect.promise(async () =>
                decodeGoal(await (await send(handler, "GET", taskPath, admin)).json()),
              );
            yield* Deferred.await(batchStarted);
            const original = yield* read();
            expect(original.steps).toContainEqual(
              expect.objectContaining({ id: "h4", status: "pending", attempt: 1 }),
            );
            const adjustment = {
              requestId: "redo-untried-h4",
              action: "redo",
              stepId: "h4",
              attempt: 1,
              nodeId: "leaf",
              planVersionId: original.execution!.workflowVersionId!,
              text: "Use the public annual report.",
            };
            const accepted = yield* Effect.promise(() =>
              send(handler, "POST", `${taskPath}/adjustments`, admin, adjustment),
            );
            expect(accepted.status).toBe(202);
            const progress = { requestId: adjustment.requestId, stepId: "h4", attempt: 1 };
            expect((yield* read()).adjustmentProgress).toEqual({ ...progress, status: "queued" });
            yield* Deferred.succeed(releaseBatch, undefined);
            yield* Deferred.await(h4Dispatched);
            expect((yield* read()).adjustmentProgress).toEqual({
              ...progress,
              status: "dispatched",
            });
            expect(calls.indexOf("h5")).toBeGreaterThan(-1);
            expect(calls.indexOf("h5")).toBeLessThan(calls.indexOf("adjustment"));
            return { taskId, adjustment, progress };
          }),
        {
          dbPath,
          agentRequests,
          goalOutput: batchOutput,
          beforeStart: ({ stage }) =>
            stage === "h4"
              ? Deferred.succeed(h4Dispatched, undefined).pipe(Effect.andThen(Effect.never))
              : Effect.void,
          beforeStepResult: (stage) =>
            ["h1", "h2", "h3"].includes(stage)
              ? Effect.suspend(() =>
                  ++batchResults === 3 ? Deferred.succeed(batchStarted, undefined) : Effect.void,
                ).pipe(Effect.andThen(Deferred.await(releaseBatch)))
              : Effect.void,
        },
      );
      const starts: AgentStart[] = [];
      const h4Running = yield* Deferred.make<void>();
      const releaseH4 = yield* Deferred.make<void>();
      yield* withServer(
        (handler, calls, awaitIdle) =>
          Effect.gen(function* () {
            const admin = yield* Effect.promise(() => signIn(handler));
            const taskPath = `${path}/${saved.taskId}`;
            const read = () =>
              Effect.promise(async () =>
                decodeGoal(await (await send(handler, "GET", taskPath, admin)).json()),
              );
            yield* Deferred.await(h4Running);
            expect((yield* read()).adjustmentProgress).toEqual({
              ...saved.progress,
              status: "running",
            });
            yield* Deferred.succeed(releaseH4, undefined);
            yield* awaitIdle(saved.taskId);
            const current = yield* read();
            expect(current.status).toBe("completed");
            expect(current.result).not.toBeNull();
            expect(current.adjustmentProgress).toBeUndefined();
            expect(batchSteps(current)).toEqual(
              ["h1", "h2", "h3", "h4", "h5"].map((id) => ({
                id,
                attempt: 1,
                status: "succeeded",
              })),
            );
            expect(calls.filter((stage) => /^h\d$/.test(stage) || stage === "adjustment")).toEqual([
              "h4",
            ]);
            const sent = starts.find(({ stage }) => stage === "h4")!;
            expect(sent.key).toContain("/leaf/h4/1/");
            expect(sent.prompt).toContain(saved.adjustment.text);
            const details = yield* Effect.promise(async () =>
              (
                await send(handler, "GET", `${taskPath}/steps/h4/messages?expectedAttempt=1`, admin)
              ).json(),
            );
            expect(details).toMatchObject({ attemptDetails: { sentInput: sent.prompt } });
          }),
        {
          dbPath,
          reopen: true,
          agentRequests,
          goalOutput: batchOutput,
          beforeStart: (input) => Effect.sync(() => void starts.push(input)),
          beforeStepResult: (stage) =>
            stage === "h4"
              ? Deferred.succeed(h4Running, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseH4)),
                )
              : Effect.void,
        },
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

it.effect("retries only the named failed step and redoes a failed H4 in its next attempt", () => {
  const starts: AgentStart[] = [];
  const results = new Map<string, number>();
  return withServer(
    (handler, calls, awaitIdle) =>
      Effect.gen(function* () {
        const admin = yield* Effect.promise(() => signIn(handler));
        const created = yield* Effect.promise(() =>
          send(handler, "POST", path, admin, { goal: "Compare outages", requestId: "failing" }),
        );
        const { taskId } = (yield* Effect.promise(() => created.json())) as { taskId: string };
        const taskPath = `${path}/${taskId}`;
        const read = () =>
          Effect.promise(async () =>
            decodeGoal(await (await send(handler, "GET", taskPath, admin)).json()),
          );
        const adjust = (input: Record<string, unknown>) =>
          Effect.promise(() => send(handler, "POST", `${taskPath}/adjustments`, admin, input));
        yield* awaitIdle(taskId);
        const failed = yield* read();
        expect(failed.status).toBe("failed");
        const planVersionId = failed.execution!.workflowVersionId!;
        const retry = {
          requestId: "retry-h5",
          action: "retry",
          stepId: "h5",
          attempt: 1,
          nodeId: "independent",
          planVersionId,
          text: "Retry the failed step.",
        };
        expect((yield* adjust(retry)).status).toBe(202);
        yield* awaitIdle(taskId);
        const retried = yield* read();
        expect(batchSteps(retried)).toEqual([
          { id: "h1", attempt: 1, status: "succeeded" },
          { id: "h2", attempt: 1, status: "succeeded" },
          { id: "h3", attempt: 1, status: "succeeded" },
          { id: "h4", attempt: 1, status: "failed" },
          { id: "h5", attempt: 2, status: "succeeded" },
        ]);
        expect(calls).not.toContain("adjustment");
        const retriedPrompt = starts.find(({ key }) => key.includes("/leaf/h5/2/"))!.prompt;
        expect(retriedPrompt).toContain("Summarize h1");
        expect(retriedPrompt).not.toContain(retry.text);
        expect(
          (yield* adjust({ ...retry, requestId: "retry-succeeded", stepId: "h1", nodeId: "leaf" }))
            .status,
        ).toBe(422);
        const redo = {
          requestId: "redo-failed-h4",
          action: "redo",
          stepId: "h4",
          attempt: 1,
          nodeId: "leaf",
          planVersionId,
          text: "Use the public annual report.",
        };
        expect((yield* adjust(redo)).status).toBe(202);
        yield* awaitIdle(taskId);
        const current = yield* read();
        expect(current.status).toBe("completed");
        expect(current.result).not.toBeNull();
        expect(batchSteps(current)).toEqual([
          ...batchSteps(retried).slice(0, 3),
          { id: "h4", attempt: 2, status: "succeeded" },
          { id: "h5", attempt: 2, status: "succeeded" },
        ]);
        expect(starts.find(({ key }) => key.includes("/leaf/h4/2/"))!.prompt).toContain(redo.text);
        expect(calls.filter((stage) => ["h1", "h2", "h3"].includes(stage))).toEqual([
          "h1",
          "h2",
          "h3",
        ]);
        expect(
          (yield* Effect.promise(() => readProjectChat(handler, admin)))
            .filter((message) => message.kind.startsWith("adjustment_"))
            .map(({ kind, actorId }) => ({ kind, actorId })),
        ).toEqual([
          { kind: "adjustment_request", actorId: "reusable-dev-token" },
          { kind: "adjustment_confirmed", actorId: "workbench" },
          { kind: "adjustment_request", actorId: "reusable-dev-token" },
          { kind: "adjustment_confirmed", actorId: "root" },
        ]);
      }),
    {
      goalOutput: batchOutput,
      beforeStart: (input) => Effect.sync(() => void starts.push(input)),
      beforeStepResult: (stage) =>
        Effect.suspend(() => {
          const count = (results.get(stage) ?? 0) + 1;
          results.set(stage, count);
          return (stage === "h4" || stage === "h5") && count === 1
            ? Effect.fail(new WorkflowAgentError({ reason: `${stage} provider failed` }))
            : Effect.void;
        }),
    },
  );
});

it.effect("routes an explicit chat redo to the same adjustment command as the step menu", () => {
  const starts: AgentStart[] = [];
  const results = new Map<string, number>();
  return withServer(
    (handler, calls, awaitIdle) =>
      Effect.gen(function* () {
        const admin = yield* Effect.promise(() => signIn(handler));
        const created = yield* Effect.promise(() =>
          send(handler, "POST", path, admin, { goal: "Compare outages", requestId: "chat-redo" }),
        );
        const { taskId } = (yield* Effect.promise(() => created.json())) as { taskId: string };
        const taskPath = `${path}/${taskId}`;
        const read = () =>
          Effect.promise(async () =>
            decodeGoal(await (await send(handler, "GET", taskPath, admin)).json()),
          );
        yield* awaitIdle(taskId);
        const failed = yield* read();
        expect(failed.status).toBe("failed");
        expect(batchSteps(failed)).toContainEqual({ id: "h4", attempt: 1, status: "failed" });

        // An ordinary step-scoped question stays read-only.
        expect(
          (yield* Effect.promise(() =>
            send(handler, "POST", `${taskPath}/messages`, admin, {
              text: "H4 现在是什么状态？",
              requestId: "chat-progress-h4",
              focus: { stepId: "h4", attempt: 1 },
            }),
          )).status,
        ).toBe(200);
        yield* awaitIdle(taskId);
        expect(calls).not.toContain("adjustment");
        expect(yield* read()).toMatchObject({ status: "failed" });

        expect(
          (yield* Effect.promise(() =>
            send(handler, "POST", `${taskPath}/messages`, admin, {
              text: "重做当前步骤，保留其他结果。",
              requestId: "chat-mismatched-redo",
              focus: { stepId: "h4", attempt: 1 },
            }),
          )).status,
        ).toBe(200);
        yield* awaitIdle(taskId);
        expect(calls).not.toContain("adjustment");
        expect(batchSteps(yield* read())).toEqual(batchSteps(failed));

        expect(
          (yield* Effect.promise(() =>
            send(handler, "POST", `${taskPath}/messages`, admin, {
              text: "就 H4 重做，改用公开年报。",
              requestId: "chat-redo-h4",
              focus: { stepId: "h4", attempt: 1 },
            }),
          )).status,
        ).toBe(200);
        yield* awaitIdle(taskId);
        const done = yield* read();
        expect(done.status).toBe("completed");
        expect(done.result).not.toBeNull();
        expect(done.adjustmentProgress).toBeUndefined();
        expect(batchSteps(done)).toEqual([
          { id: "h1", attempt: 1, status: "succeeded" },
          { id: "h2", attempt: 1, status: "succeeded" },
          { id: "h3", attempt: 1, status: "succeeded" },
          { id: "h4", attempt: 2, status: "succeeded" },
          { id: "h5", attempt: 1, status: "succeeded" },
        ]);
        const redoStart = starts.find(({ key }) => key.includes("/leaf/h4/2/"));
        expect(redoStart!.prompt).toContain("Use the public annual report.");
        expect(
          (yield* Effect.promise(() => readProjectChat(handler, admin)))
            .filter((message) => message.kind.startsWith("adjustment_"))
            .map(({ kind, actorId }) => ({ kind, actorId })),
        ).toEqual([
          { kind: "adjustment_request", actorId: "reusable-dev-token" },
          { kind: "adjustment_confirmed", actorId: "root" },
        ]);
        const replies = (yield* Effect.promise(() => readProjectChat(handler, admin)))
          .filter((message) => message.kind === "root_reply")
          .map((message) => message.text);
        expect(replies).toEqual(
          expect.arrayContaining([
            expect.stringContaining("重做范围与当前讨论的步骤尝试不一致"),
            expect.stringContaining("已记录对 h4 的重做请求"),
          ]),
        );
      }),
    {
      goalOutput: (stage, prompt) =>
        stage === "message"
          ? prompt.includes("就 H4 重做")
            ? {
                reply: "好的，按新的要求安排 H4 重做。",
                action: {
                  kind: "redo",
                  stepId: "h4",
                  requirement: "Use the public annual report.",
                },
              }
            : prompt.includes("重做当前步骤")
              ? { reply: "重做步骤。", action: { kind: "redo", stepId: "h5" } }
              : "H4 在第一次尝试中失败了。"
          : batchOutput(stage),
      beforeStart: (input) => Effect.sync(() => void starts.push(input)),
      beforeStepResult: (stage) =>
        Effect.suspend(() => {
          const count = (results.get(stage) ?? 0) + 1;
          results.set(stage, count);
          return stage === "h4" && count === 1
            ? Effect.fail(new WorkflowAgentError({ reason: "h4 provider failed" }))
            : Effect.void;
        }),
    },
  );
});

it.effect(
  "clarifies a project chat replan before creating a new pinned revision and delivery",
  () => {
    let rejectedWrite: "checkpoint" | "plan" | undefined;
    return withServer(
      (handler, calls, awaitIdle, _persisted, _beforeNextActivityRead, _reviewerToken, roleChat) =>
        Effect.gen(function* () {
          const admin = yield* Effect.promise(() => signIn(handler));
          const taskId = yield* Effect.promise(async () => {
            const created = await send(handler, "POST", path, admin, {
              goal: "Investigate the outage",
              requestId: "replan-goal",
            });
            expect(created.status).toBe(200);
            return ((await created.json()) as { taskId: string }).taskId;
          });
          yield* awaitIdle(taskId);
          const taskPath = `${path}/${taskId}`;
          const read = () =>
            Effect.promise(async () =>
              decodeGoal(await (await send(handler, "GET", taskPath, admin)).json()),
            );
          const original = yield* read();
          expect(original.status).toBe("completed");
          const originalPlan = yield* Effect.promise(async () => {
            const response = await send(handler, "GET", `${taskPath}/plan`, admin);
            expect(response.status).toBe(200);
            return response.json();
          });
          const request = {
            requestId: "replan-leaf",
            action: "replan",
            stepId: "leaf",
            attempt: 1,
            nodeId: "leaf",
            planVersionId: original.execution!.workflowVersionId!,
            text: "Include regional counts.",
          };
          const adjust = (input: typeof request & { clarifies?: string }) =>
            Effect.promise(() => send(handler, "POST", `${taskPath}/adjustments`, admin, input));
          expect((yield* adjust(request)).status).toBe(202);
          yield* awaitIdle(taskId);
          const waiting = yield* read();
          expect(waiting).toMatchObject({
            status: "completed",
            result: original.result,
            steps: original.steps,
            adjustmentQuestion: { request, message: "Which region?" },
          });
          expect(calls.filter((call) => call === "leaf")).toEqual(["leaf"]);
          const feedback = yield* Effect.promise(() =>
            send(handler, "POST", chatPath, admin, {
              kind: "feedback",
              requestId: "replan-offline-feedback",
              roleId: "offline",
              task: { taskId },
              text: "Cite the original report.",
            }),
          );
          expect(feedback.status).toBe(202);
          yield* roleChat().awaitIdle;
          expect((yield* adjust({ ...request, requestId: "other-adjustment" })).status).toBe(409);
          expect((yield* read()).adjustmentQuestion).toEqual(waiting.adjustmentQuestion);
          const answered = {
            ...request,
            requestId: "region-answer",
            clarifies: request.requestId,
            text: "Use the Asia region.",
          };
          for (const write of ["checkpoint", "plan"] as const) {
            rejectedWrite = write;
            expect((yield* adjust(answered)).status).toBe(202);
            yield* awaitIdle(taskId);
            expect(yield* read()).toMatchObject({
              adjustmentPending: true,
              result: original.result,
              steps: original.steps,
              execution: { workflowVersionId: request.planVersionId },
            });
            expect(
              (yield* Effect.promise(() => readProjectChat(handler, admin))).map((m) => m.kind),
            ).not.toContain("adjustment_failed");
            expect((yield* adjust({ ...request, requestId: "while-queued" })).status).toBe(409);
          }
          rejectedWrite = undefined;
          expect((yield* adjust(answered)).status).toBe(202);
          yield* awaitIdle(taskId);
          expect(calls.filter((call) => call === "adjustment")).toHaveLength(2);
          const changed = yield* read();
          expect(changed.execution?.workflowVersionId).not.toBe(
            original.execution?.workflowVersionId,
          );
          expect(changed.steps).toMatchObject([
            {
              id: "leaf",
              attempt: 2,
              input: "Research Asia outage counts",
              expectedOutput: "Asia outage counts by region",
            },
          ]);
          expect(changed.status).toBe("completed");
          expect(changed.result?.id).not.toBe(original.result?.id);
          expect(changed.adjustmentQuestion).toBeUndefined();
          yield* Effect.promise(async () => {
            const current = await send(handler, "GET", `${taskPath}/plan`, admin);
            expect(current.status).toBe(200);
            expect(await current.json()).toMatchObject({
              versionId: changed.execution?.workflowVersionId,
              steps: [{ input: "Research Asia outage counts" }],
            });
            const query = new URLSearchParams({ versionId: request.planVersionId });
            const historical = await send(handler, "GET", `${taskPath}/plan?${query}`, admin);
            expect(historical.status).toBe(200);
            expect(await historical.json()).toEqual(originalPlan);
          });
          expect(changed.originalPlanVersionId).toBe(request.planVersionId);
          expect((yield* adjust({ ...answered, text: "Use Europe." })).status).toBe(409);
          expect((yield* adjust({ ...request, requestId: "stale-replan" })).status).toBe(409);
          const history = yield* Effect.promise(() => readProjectChat(handler, admin));
          expect(history.filter((entry) => entry.kind === "delivery")).toMatchObject([
            { resultId: original.result?.id },
            { resultId: changed.result?.id },
          ]);
          expect(changed.conversation).toEqual(
            expect.arrayContaining([
              expect.objectContaining({ id: original.result!.id, text: original.result!.text }),
              expect.objectContaining({ id: changed.result!.id, text: changed.result!.text }),
            ]),
          );
          expect(history.map((entry) => entry.kind)).toEqual([
            "user",
            "workbench",
            "delivery",
            "adjustment_request",
            "adjustment_clarification",
            "role_feedback",
            "workbench",
            "adjustment_request",
            "adjustment_confirmed",
            "delivery",
          ]);
          expect(history[6]).toMatchObject({
            kind: "workbench",
            text: expect.stringContaining("Could not extract role memory"),
          });
          expect(history.find((entry) => entry.kind === "adjustment_confirmed")).toMatchObject({
            actorId: "root",
            adjustment: {
              planVersionId: request.planVersionId,
              resultingPlanVersionId: changed.execution?.workflowVersionId,
            },
          });
        }),
      {
        roleChat: true,
        adjustmentOutput: (prompt) =>
          prompt.includes("Use the Asia region.")
            ? {
                decision: "confirm",
                message: "Use Asia counts for the research step.",
                replacement: {
                  input: "Research Asia outage counts",
                  expectedOutput: "Asia outage counts by region",
                },
              }
            : { decision: "clarify", message: "Which region?" },
        synthesisOutput: (starts) =>
          starts === 1 ? "Original formal report" : "Revised formal report",
        prepareDatabase(database) {
          database.function("reject_confirmation_write", (write) =>
            Number(write === rejectedWrite),
          );
          database.exec(`CREATE TEMP TRIGGER legacy_delivery_chat AFTER INSERT ON workbench_project_chat_messages
            WHEN json_extract(NEW.snapshot, '$.kind') = 'delivery' AND json_extract(NEW.snapshot, '$.text') = 'Original formal report'
            BEGIN UPDATE workbench_project_chat_messages SET snapshot = json_remove(snapshot, '$.resultId') WHERE id = NEW.id; END`);
          database.exec(`CREATE TEMP TRIGGER reject_confirmation_checkpoint BEFORE INSERT ON workbench_goal_activities
            WHEN NEW.activity_key LIKE 'adjustment/%' AND json_type(NEW.snapshot, '$.output') IS NOT NULL AND reject_confirmation_write('checkpoint')
            BEGIN SELECT RAISE(FAIL, 'confirmation checkpoint write failed'); END`);
          database.exec(`CREATE TEMP TRIGGER reject_confirmed_plan BEFORE INSERT ON workbench_goal_versions
            WHEN reject_confirmation_write('plan') BEGIN SELECT RAISE(FAIL, 'confirmed plan write failed'); END`);
        },
      },
    );
  },
);

it.effect.each(["root reply", "Workbench fallback"] as const)(
  "retries only the staged conclusion after a formal result save failure with a %s",
  (noticeKind) => {
    const failDeliveryNotice = noticeKind === "Workbench fallback";
    let rejectSave = true;
    return withServer(
      (handler, calls, awaitIdle) =>
        Effect.gen(function* () {
          const admin = yield* Effect.promise(() => signIn(handler));
          const created = yield* Effect.promise(
            async () =>
              (
                await send(handler, "POST", path, admin, {
                  goal: "Produce a formal report",
                  requestId: "retry-formal-save",
                })
              ).json() as Promise<{ taskId: string }>,
          );
          const { taskId } = created;
          const read = () =>
            Effect.promise(async () =>
              decodeGoal(await (await send(handler, "GET", `${path}/${taskId}`, admin)).json()),
            );
          yield* awaitIdle(taskId);
          const pending = yield* read();
          expect(pending.status).toBe("pending_delivery");
          expect(pending.result).toBeNull();
          expect(pending.steps).toEqual(
            expect.arrayContaining([expect.objectContaining({ status: "succeeded" })]),
          );
          const notices = () =>
            Effect.promise(async () =>
              (await readProjectChat(handler, admin)).filter(
                (message) => message.kind === "blocked",
              ),
            );
          const blocked = yield* notices();
          expect(blocked).toEqual([
            expect.objectContaining({
              taskId,
              actorId: failDeliveryNotice ? "workbench" : "root",
              text: failDeliveryNotice
                ? pending.message
                : "The report is ready but could not be saved. Retry saving it.",
            }),
          ]);
          expect(calls.filter((stage) => stage === "proactive")).toHaveLength(1);
          const before = [...calls];
          const failedAgain = yield* Effect.promise(() =>
            send(handler, "POST", `${path}/${taskId}/result/retry`, admin, {}),
          );
          expect(failedAgain.status).toBe(202);
          yield* awaitIdle(taskId);
          expect(yield* notices()).toEqual(blocked);
          expect(calls).toEqual(before);
          rejectSave = false;
          const retry = yield* Effect.promise(() =>
            send(handler, "POST", `${path}/${taskId}/result/retry`, admin, {}),
          );
          expect(retry.status).toBe(202);
          yield* awaitIdle(taskId);
          const completed = yield* read();
          expect(completed.status).toBe("completed");
          expect(completed.result?.text).toBe("Formal team report");
          expect(completed.steps).toEqual(pending.steps);
          expect(calls).toEqual(before);

          const repeated = yield* Effect.promise(() =>
            send(handler, "POST", `${path}/${taskId}/result/retry`, admin, {}),
          );
          expect(repeated.status).toBe(202);
          yield* awaitIdle(taskId);
          const afterRepeat = yield* read();
          expect(afterRepeat.result).toEqual(completed.result);
          expect(calls).toEqual(before);
        }),
      {
        failDeliveryNotice,
        prepareDatabase(database) {
          database.function("should_reject_formal_save", () => Number(rejectSave));
          database.exec(`CREATE TEMP TRIGGER reject_formal_save BEFORE INSERT ON workbench_goal_results WHEN should_reject_formal_save()
          BEGIN SELECT RAISE(ABORT, 'test storage failure'); END;`);
        },
      },
    );
  },
);

it.effect("keeps provenance on each exact formal result and reads legacy bare records", () =>
  withServer(
    (handler, _calls, awaitIdle, persisted) =>
      Effect.gen(function* () {
        const admin = yield* Effect.promise(() => signIn(handler));
        const created = yield* Effect.promise(
          async () =>
            (
              await send(handler, "POST", path, admin, {
                goal: "Investigate the outage",
                requestId: "provenance-history",
              })
            ).json() as Promise<{ taskId: string }>,
        );
        const { taskId } = created;
        yield* awaitIdle(taskId);
        const taskPath = `${path}/${taskId}`;
        const read = () =>
          Effect.promise(async () =>
            decodeGoal(await (await send(handler, "GET", taskPath, admin)).json()),
          );
        const adjust = (input: object) =>
          Effect.promise(() => send(handler, "POST", `${taskPath}/adjustments`, admin, input));
        const original = yield* read();
        expect(original.result?.text).toBe("Original formal report");
        expect(original.result?.planVersionId).toBe(original.execution?.workflowVersionId);
        expect(original.result?.attempts).toEqual([{ stepId: "leaf", attempt: 1 }]);
        const request = {
          requestId: "provenance-replan",
          action: "replan",
          stepId: "leaf",
          attempt: 1,
          nodeId: "leaf",
          planVersionId: original.execution!.workflowVersionId!,
          text: "Include regional counts.",
        };
        expect((yield* adjust(request)).status).toBe(202);
        yield* awaitIdle(taskId);
        expect(
          (yield* adjust({
            ...request,
            requestId: "provenance-answer",
            clarifies: request.requestId,
            text: "Use the Asia region.",
          })).status,
        ).toBe(202);
        yield* awaitIdle(taskId);
        const changed = yield* read();
        expect(changed.result?.text).toBe("Revised formal report");
        expect(changed.result?.id).not.toBe(original.result?.id);
        expect(changed.result?.planVersionId).toBe(changed.execution?.workflowVersionId);
        expect(changed.result?.planVersionId).not.toBe(original.result?.planVersionId);
        expect(changed.result?.attempts).toEqual([{ stepId: "leaf", attempt: 2 }]);
        // Each conversation result record carries the provenance of its own delivery.
        const byId = new Map(
          (changed.conversation ?? [])
            .filter((message) => message.role === "assistant")
            .map((message) => [message.id, message]),
        );
        expect(byId.get(original.result!.id)).toMatchObject({
          resultProvenance: {
            planVersionId: original.result!.planVersionId,
            attempts: [{ stepId: "leaf", attempt: 1 }],
          },
        });
        expect(byId.get(changed.result!.id)).toMatchObject({
          resultProvenance: { planVersionId: changed.result!.planVersionId },
        });
        // Records saved before provenance existed stay readable without it.
        yield* Effect.promise(async () => {
          await expect
            .poll(() => {
              try {
                persisted().mutate(taskId, (goal) => {
                  goal.conversation = goal.conversation?.map(
                    ({ resultProvenance: _dropped, ...rest }) => rest,
                  );
                  if (goal.result && !Array.isArray(goal.result)) {
                    const { planVersionId: _plan, attempts: _attempts, ...rest } = goal.result;
                    goal.result = rest;
                  }
                });
                return true;
              } catch (error) {
                if (error instanceof Error && error.message === "database is locked") return false;
                throw error;
              }
            })
            .toBe(true);
        });
        const legacy = yield* read();
        expect(legacy.result?.text).toBe(changed.result?.text);
        expect(legacy.conversation?.some((message) => message.id === original.result!.id)).toBe(
          true,
        );
      }),
    {
      roleChat: true,
      adjustmentOutput: (prompt) =>
        prompt.includes("Use the Asia region.")
          ? {
              decision: "confirm",
              message: "Use Asia counts for the research step.",
              replacement: {
                input: "Research Asia outage counts",
                expectedOutput: "Asia outage counts by region",
              },
            }
          : { decision: "clarify", message: "Which region?" },
      synthesisOutput: (starts) =>
        starts === 1 ? "Original formal report" : "Revised formal report",
    },
  ),
);

it.effect(
  "E13: an undispatched consumer waits for approval, then reads the replacement output",
  () => {
    const taskPrompts: { stage: string; prompt: string }[] = [];
    return withServer(
      (handler, calls, awaitIdle, _store, _beforeNextActivityRead, reviewerToken) =>
        Effect.gen(function* () {
          const admin = yield* Effect.promise(() => signIn(handler));
          const reviewRequirements = { teamId: "team-1", rules: [explicitReview] };
          const taskId = yield* Effect.promise(async () => {
            const response = await send(handler, "POST", path, admin, {
              goal: "Reviewed goal with a downstream consumer",
              requestId: "chain-goal",
              reviewRequirements,
            });
            expect(response.status).toBe(200);
            return ((await response.json()) as { taskId: string }).taskId;
          });
          const read = async () =>
            decodeGoal(await (await send(handler, "GET", `${path}/${taskId}`, admin)).json());
          const reviews = async () =>
            (
              await send(handler, "GET", `/api/workbench/tasks/${taskId}/review`, admin)
            ).json() as Promise<{
              currentUserId: string;
              task: WorkbenchTaskReviewState;
            }>;
          const decide = (input: object) =>
            handler(
              new Request("http://127.0.0.1/api/workbench/reviews/decide", {
                method: "POST",
                headers: {
                  authorization: `Bearer ${reviewerToken()}`,
                  "content-type": "application/json",
                },
                body: JSON.stringify(input),
              }),
            );
          const consumerRuns = () => taskPrompts.filter(({ stage }) => stage === "consumer");
          yield* awaitIdle(taskId);
          yield* Effect.promise(async () => {
            // The first plan is withheld until the review requirement is confirmed.
            expect(await read()).toMatchObject({ status: "waiting_input" });
            const reply = await send(handler, "POST", `${path}/${taskId}/messages`, admin, {
              text: "Keep the sources review on the leaf output.",
              requestId: "chain-confirm-review",
              reviewRequirements,
            });
            expect(reply.status).toBe(200);
          });
          yield* awaitIdle(taskId);

          yield* Effect.promise(async () => {
            // The leaf gate holds the consumer, so nothing downstream has read the output yet.
            expect(consumerRuns()).toHaveLength(0);
            expect((await read()).steps.find((step) => step.id === "independent")).toMatchObject({
              status: "succeeded",
            });
          });

          yield* Effect.promise(async () => {
            const open = (await reviews()).task.reviews.filter((entry) => entry.status === "open");
            const gate = open.find((entry) => entry.stepId.startsWith("review/leaf"));
            expect(gate).toBeDefined();
            const returned = await decide({
              taskId,
              stepId: gate!.stepId,
              attempt: gate!.attempt,
              decision: "return",
              reason: "Verify the leaf source",
              returnToStepId: "leaf",
              requestId: "chain-return",
            });
            expect(returned.status).toBe(200);
          });
          yield* awaitIdle(taskId);
          yield* Effect.promise(async () => {
            const afterReturn = await read();
            expect(afterReturn.steps.find((step) => step.id === "leaf")).toMatchObject({
              attempt: 2,
            });
            // The gate held the consumer, so it never ran: it keeps its first attempt and waits
            // for the new output rather than gaining a fake rework history.
            const consumer = afterReturn.steps.find((step) => step.id === "consumer");
            expect(consumer?.status).not.toBe("succeeded");
            expect(consumer?.attempt).toBe(1);
            // The parallel branch never read the returned output, so it keeps its result.
            expect(afterReturn.steps.find((step) => step.id === "independent")).toMatchObject({
              attempt: 1,
              status: "succeeded",
            });
            // Nothing was dispatched for the consumer before the new output passed review.
            expect(consumerRuns()).toHaveLength(0);
          });

          yield* Effect.promise(async () => {
            const open = (await reviews()).task.reviews.filter((entry) => entry.status === "open");
            const gates = open.filter((entry) => entry.stepId.startsWith("review/leaf"));
            // Every gate on the returned output reopens on the new attempt.
            expect(gates.length).toBeGreaterThan(0);
            expect(gates.every((entry) => entry.attempt === 2)).toBe(true);
            for (const gate of gates) {
              const approved = await decide({
                taskId,
                stepId: gate.stepId,
                attempt: gate.attempt,
                decision: "approve",
                requestId: `chain-approve-${gate.stepId}`,
              });
              expect(approved.status).toBe(200);
            }
          });
          yield* awaitIdle(taskId);
          yield* Effect.promise(async () => {
            // Only now does the consumer run, and it read the approved new output.
            expect(consumerRuns()).toHaveLength(1);
            expect(consumerRuns()[0]!.prompt).toContain("Internal leaf evidence (attempt 2)");
            expect(consumerRuns()[0]!.prompt).not.toContain("Internal leaf evidence (attempt 1)");
          });
        }),
      { review: true, downstream: true, taskPrompts },
    );
  },
);

it.effect("records delivery provenance on the saved formal result", () =>
  withServer((handler, _calls, awaitIdle) =>
    Effect.gen(function* () {
      const admin = yield* Effect.promise(() => signIn(handler));
      const created = yield* Effect.promise(
        async () =>
          (
            await send(handler, "POST", path, admin, {
              goal: "Produce a formal report",
              requestId: "delivery-provenance",
            })
          ).json() as Promise<{ taskId: string }>,
      );
      const { taskId } = created;
      yield* awaitIdle(taskId);
      const completed = yield* Effect.promise(async () =>
        decodeGoal(await (await send(handler, "GET", `${path}/${taskId}`, admin)).json()),
      );
      expect(completed.status).toBe("completed");
      expect(completed.result).toMatchObject({
        text: "Formal team report",
        planVersionId: expect.any(String),
        attempts: [{ stepId: "leaf", attempt: 1 }],
      });
    }),
  ),
);

it.effect(
  "reviews a real root goal through authenticated HTTP, reworks only the returned branch and resumes after every required approval",
  () => {
    const taskPrompts: { stage: string; prompt: string }[] = [];
    const retrospective = Deferred.makeUnsafe<string>();
    return withServer(
      (handler, calls, awaitIdle, _store, _beforeNextActivityRead, reviewerToken) =>
        Effect.gen(function* () {
          const admin = yield* Effect.promise(() => signIn(handler));
          const rootMemory = "Start evidence reviews from the primary source.";
          yield* Effect.promise(async () => {
            const saved = await send(handler, "PUT", roleMemoryPath("team-1", "root"), admin, {
              requestId: "review-root-memory",
              expectedRevision: 0,
              content: rootMemory,
            });
            expect(saved.status).toBe(200);
          });
          const reviewRequirements = {
            teamId: "team-1",
            rules: [explicitReview],
          };
          const submission = {
            goal: "Reviewed goal",
            requestId: "review-goal",
            reviewRequirements,
          };
          const taskId = yield* Effect.promise(async () => {
            const oversized = await send(handler, "POST", path, admin, {
              ...submission,
              reviewRequirements: {
                ...reviewRequirements,
                rules: Array.from({ length: 33 }, (_, index) => ({
                  ...explicitReview,
                  ruleId: String(index),
                })),
              },
            });
            expect(oversized.status).toBe(400);
            const response = await send(handler, "POST", path, admin, submission);
            expect(response.status).toBe(200);
            return ((await response.json()) as { taskId: string }).taskId;
          });
          const read = async () => {
            const snapshot = decodeGoal(
              await (await send(handler, "GET", `${path}/${taskId}`, admin)).json(),
            );
            return { ...snapshot, conversation: snapshot.conversation ?? [] };
          };
          const reviews = async () =>
            (
              await send(handler, "GET", `/api/workbench/tasks/${taskId}/review`, admin)
            ).json() as Promise<{ currentUserId: string; task: WorkbenchTaskReviewState }>;
          const planPath = `${path}/${taskId}/plan`;
          yield* awaitIdle(taskId);
          yield* Effect.promise(async () => {
            expect(await read()).toMatchObject({
              status: "waiting_input",
              message: expect.stringContaining("omitted required review"),
              canEditReviewRequirements: true,
              steps: [],
              reviewRequirements,
            });
            expect((await send(handler, "GET", planPath, admin)).status).toBe(404);
            expect(calls).toEqual(["plan"]);
            const reply = await send(handler, "POST", `${path}/${taskId}/messages`, admin, {
              text: "The leaf evidence requires quality approval before delivery.",
              requestId: "correct-review",
              reviewRequirements,
            });
            expect(reply.status).toBe(200);
            expect(await reply.json()).toEqual({ taskId });
          });
          yield* awaitIdle(taskId);
          const { original, plan, decide } = yield* Effect.promise(async () => {
            const original = await read();
            expect(original.status, original.message).toBe("waiting_review");
            const planResponse = await send(handler, "GET", planPath, admin);
            expect(planResponse.status).toBe(200);
            const plan = await planResponse.json();
            expect(plan).toMatchObject({
              versionId: original.execution?.workflowVersionId,
              reviewRequirements,
              steps: expect.arrayContaining([expect.objectContaining({ id: "leaf" })]),
            });
            expect(
              (await send(handler, "GET", planPath.replace("project-1", "other-project"), admin))
                .status,
            ).toBe(404);
            const pending = await reviews();
            expect(pending.currentUserId).toMatch(/^reviewer-session:/);
            const openReviews = pending.task.reviews.filter((entry) => entry.status === "open");
            expect(openReviews).toHaveLength(2);
            expect(taskPrompts.find(({ stage }) => stage === "plan")?.prompt).toContain(rootMemory);
            const notices = taskPrompts.filter(({ stage }) => stage === "proactive");
            expect(notices).toHaveLength(2);
            for (const { prompt } of notices) expect(prompt).not.toContain(rootMemory);
            expect(
              (await readProjectChat(handler, admin)).filter(
                (message) => message.kind === "review",
              ),
            ).toEqual(
              openReviews.map(({ stepId, attempt }) =>
                expect.objectContaining({
                  taskId,
                  actorId: "root",
                  text: "Please review the current output.",
                  step: { id: stepId, attempt },
                }),
              ),
            );
            const first = pending.task.reviews[0];
            if (!first) throw new Error("Expected an open review");
            const returned = {
              taskId,
              stepId: first.stepId,
              attempt: first.attempt,
              decision: "return",
              reason: "Verify sources",
              returnToStepId: "leaf",
              requestId: "return-1",
              actorId: "forged",
            };
            const decidePath = "/api/workbench/reviews/decide";
            const denied = await send(handler, "POST", decidePath, admin, returned);
            expect(denied.status).toBe(403);
            expect(await denied.json()).toMatchObject({ error: { code: "wrong_reviewer" } });
            const decide = (input: object) =>
              handler(
                new Request(`http://127.0.0.1${decidePath}`, {
                  method: "POST",
                  headers: {
                    authorization: `Bearer ${reviewerToken()}`,
                    "content-type": "application/json",
                  },
                  body: JSON.stringify(input),
                }),
              );
            expect((await decide(returned)).status).toBe(200);
            expect((await decide(returned)).status).toBe(200);
            return { original, plan, decide };
          });
          yield* awaitIdle(taskId);
          yield* Effect.promise(async () => {
            const next = await reviews();
            const reopened = next.task.reviews.filter((entry) => entry.status === "open");
            expect(reopened.map((entry) => entry.attempt)).toEqual([2, 2]);
            const reworked = await read();
            expect(
              reworked.steps.find((step: { id: string }) => step.id === "independent"),
            ).toEqual(original.steps.find((step: { id: string }) => step.id === "independent"));
            for (const entry of reopened) {
              expect(
                (
                  await decide({
                    taskId,
                    stepId: entry.stepId,
                    attempt: entry.attempt,
                    decision: "approve",
                    requestId: `approve-${entry.stepId}`,
                  })
                ).status,
              ).toBe(200);
            }
          });
          yield* awaitIdle(taskId);
          yield* Effect.promise(async () => {
            const completed = await read();
            expect(completed.status).toBe("completed");
            const history = (await reviews()).task.reviews;
            expect(
              (await readProjectChat(handler, admin))
                .filter((message) => message.kind === "review")
                .map((message) => message.step),
            ).toEqual(history.map(({ stepId, attempt }) => ({ id: stepId, attempt })));
            expect(
              history.filter((entry: { status: string }) =>
                ["approved", "returned"].includes(entry.status),
              ),
            ).toHaveLength(3);
            expect(
              history
                .filter((entry: { decidedByActorId?: string }) => entry.decidedByActorId)
                .every((entry) => entry.decidedByActorId === goalReviewerId),
            ).toBe(true);
            expect(completed.result).toMatchObject({ text: "Formal team report" });
            expect(await (await send(handler, "GET", planPath, admin)).json()).toEqual(plan);
          });
          const prompt = yield* Deferred.await(retrospective);
          const source = prompt.split("Recorded source:\n")[1]!.split("\n")[0]!;
          expect(JSON.parse(JSON.parse(source))).toMatchObject({
            attempt: 2,
            reviewFeedback: [{ attempt: 1, reason: "Verify sources" }],
          });
          expect(prompt).not.toContain("Internal leaf evidence");
        }),
      {
        review: true,
        roleChat: true,
        taskPrompts,
        onMemoryResult: (prompt) =>
          prompt.includes("Verify sources")
            ? Deferred.succeed(retrospective, prompt).pipe(Effect.asVoid)
            : Effect.void,
      },
    );
  },
);

const previewCardId = (taskId: string, planVersionId: string) =>
  JSON.stringify([taskId, "conversation", `preview/${planVersionId}`]);

it.effect("never starts a draft from chat text, even the old command on the current card", () => {
  return withServer(
    (handler, calls, awaitIdle, _store, _before, _token, roleChat) =>
      Effect.gen(function* () {
        const admin = yield* Effect.promise(() => signIn(handler));
        const created = yield* Effect.promise(() =>
          send(handler, "POST", `${path}/drafts`, admin, {
            requestId: "card-draft",
            goal: "Assess the outage",
          }),
        );
        const { taskId } = (yield* Effect.promise(() => created.json())) as { taskId: string };
        const taskPath = `${path}/${taskId}`;
        const read = () =>
          Effect.promise(async () =>
            decodeGoal(await (await send(handler, "GET", taskPath, admin)).json()),
          );
        yield* Effect.promise(() => send(handler, "POST", `${taskPath}/preview`, admin, {}));
        yield* awaitIdle(taskId);
        const version = (yield* read()).execution!.workflowVersionId!;
        for (const text of ["按这一版启动", "就按这个来"]) {
          const response = yield* Effect.promise(() =>
            send(handler, "POST", chatPath, admin, {
              kind: "question",
              requestId: `chat-${text}`,
              roleId: "root",
              text,
              replyTo: previewCardId(taskId, version),
            }),
          );
          expect(response.status).toBe(202);
          yield* roleChat().awaitIdle;
        }
        yield* awaitIdle(taskId);
        const after = yield* read();
        expect(after.status).toBe("awaiting_start");
        expect(after.startConfirmation).toBeUndefined();
        expect(calls).toEqual(["plan", "role-question", "role-question"]);
        const messages = yield* Effect.promise(() => readProjectChat(handler, admin));
        expect(
          messages.some((message) => "action" in message && message.action?.kind === "start"),
        ).toBe(false);

        // Only the full-plan confirmation (the start route) authorizes; replays build one run.
        const confirm = { requestId: "confirm-plan", planVersionId: version };
        const [first, duplicate] = yield* Effect.promise(async () =>
          Promise.all([
            send(handler, "POST", `${taskPath}/start`, admin, confirm),
            send(handler, "POST", `${taskPath}/start`, admin, confirm),
          ]),
        );
        expect(yield* Effect.promise(() => duplicate.json())).toEqual(
          yield* Effect.promise(() => first.json()),
        );
        yield* awaitIdle(taskId);
        const done = yield* read();
        expect(done.status).toBe("completed");
        expect(done.startConfirmation).toMatchObject({ planVersionId: version });
        expect(calls).toEqual(["plan", "role-question", "role-question", "leaf", "synthesis"]);
      }),
    { roleChat: true },
  );
});

it.effect("answers a project delegation intent with New task guidance and creates no draft", () => {
  return withServer(
    (handler, calls, _idle, _store, _before, _token, roleChat) =>
      Effect.gen(function* () {
        const admin = yield* Effect.promise(() => signIn(handler));
        yield* Effect.promise(() =>
          send(handler, "POST", chatPath, admin, {
            kind: "question",
            requestId: "explore-first",
            roleId: "root",
            text: "年报里哪些章节最值得自动化？",
          }),
        );
        yield* roleChat().awaitIdle;
        const messages = yield* Effect.promise(() => readProjectChat(handler, admin));
        expect(messages.map(({ kind }) => kind)).toEqual(["role_question", "role_reply"]);
        // Exploratory discussion carries no action at all.
        expect(messages.at(-1)).not.toHaveProperty("action");
        expect(calls).toEqual(["role-question"]);

        const delegation = yield* Effect.promise(() =>
          send(handler, "POST", chatPath, admin, {
            kind: "question",
            requestId: "delegate-annual-report",
            roleId: "root",
            text: "把年报要点整理成一份给管理层的清单。",
          }),
        );
        expect(delegation.status).toBe(202);
        yield* roleChat().awaitIdle;
        const after = yield* Effect.promise(() => readProjectChat(handler, admin));
        const reply = after.at(-1)!;
        // A delegation intent only points at New task; it never creates a draft.
        expect(reply).toMatchObject({ kind: "role_reply", action: { kind: "new_task" } });
        // The stored text is only the role's answer: the client localizes the
        // New task guidance itself, so no Chinese copy is baked into the record.
        expect(reply.text).toBe("好的，我来安排。");
        expect(reply.taskId).toBeUndefined();
        expect(after).toHaveLength(messages.length + 2);
        expect(calls).toEqual(["role-question", "role-question"]);

        const activity = yield* Effect.promise(
          async () =>
            (await (
              await send(handler, "GET", "/api/workbench/projects/project-1/activity", admin)
            ).json()) as { tasks: unknown[] },
        );
        expect(activity.tasks).toEqual([]);

        const replay = yield* Effect.promise(() =>
          send(handler, "POST", chatPath, admin, {
            kind: "question",
            requestId: "delegate-annual-report",
            roleId: "root",
            text: "把年报要点整理成一份给管理层的清单。",
          }),
        );
        expect(yield* Effect.promise(() => replay.json())).toEqual(
          yield* Effect.promise(() => delegation.json()),
        );
      }),
    {
      roleChat: true,
      roleAnswer: (prompt) =>
        prompt.includes("把年报要点整理成一份给管理层的清单")
          ? {
              answer: "好的，我来安排。",
              action: {
                kind: "draft",
                goal: "整理年报要点",
                deliverable: "管理层要点清单",
                acceptance: "覆盖全部章节",
              },
            }
          : "这确实值得讨论。",
    },
  );
});

it.effect("a non-root role replying to a preview card is still answered as ordinary chat", () => {
  return withServer(
    (handler, calls, _idle, _store, _before, _token, roleChat) =>
      Effect.gen(function* () {
        const admin = yield* Effect.promise(() => signIn(handler));
        // A card-shaped replyTo plus the exact start command must not strand the
        // question when the addressee is not the configured root: the message is
        // accepted and then answered through the ordinary ask/answer path.
        yield* Effect.promise(() =>
          send(handler, "POST", chatPath, admin, {
            kind: "question",
            requestId: "independent-card",
            roleId: "independent",
            replyTo: previewCardId("root-task", "preview-1"),
            text: "按这一版启动",
          }),
        );
        yield* roleChat().awaitIdle;
        const messages = yield* Effect.promise(() => readProjectChat(handler, admin));
        expect(messages.map(({ kind }) => kind)).toEqual(["role_question", "role_reply"]);
        const reply = messages.at(-1)!;
        expect("action" in reply && reply.action).toBeFalsy();
        expect(calls).toEqual(["role-question"]);
      }),
    {
      roleChat: true,
      roleAnswer: () => ({ answer: "这个版本由 root 负责，请直接回复 root 的预览卡。" }),
    },
  );
});

it.effect("a non-root project role points at New task without creating anything", () => {
  return withServer(
    (handler, calls, _idle, _store, _before, _token, roleChat) =>
      Effect.gen(function* () {
        const admin = yield* Effect.promise(() => signIn(handler));
        yield* Effect.promise(() =>
          send(handler, "POST", chatPath, admin, {
            kind: "question",
            requestId: "non-root-delegate",
            roleId: "independent",
            text: "把年报要点整理成一份清单。",
          }),
        );
        yield* roleChat().awaitIdle;
        const messages = yield* Effect.promise(() => readProjectChat(handler, admin));
        expect(messages.map(({ kind }) => kind)).toEqual(["role_question", "role_reply"]);
        const reply = messages.at(-1)!;
        // A non-root role answering project-level chat still surfaces the same
        // non-mutating New task guidance marker, never a draft or an adjustment.
        expect(reply).toMatchObject({ action: { kind: "new_task" } });
        expect(reply.text).toBe("我可以帮忙整理。");
        expect(reply.taskId).toBeUndefined();
        expect(calls).toEqual(["role-question"]);
        const activity = yield* Effect.promise(
          async () =>
            (await (
              await send(handler, "GET", "/api/workbench/projects/project-1/activity", admin)
            ).json()) as { tasks: unknown[] },
        );
        expect(activity.tasks).toEqual([]);
      }),
    {
      roleChat: true,
      roleAnswer: () => ({
        answer: "我可以帮忙整理。",
        action: { kind: "draft", goal: "整理年报要点" },
      }),
    },
  );
});

it.effect("an anchored router follow-up only edits draft tasks", () => {
  return withServer(
    (handler, calls, awaitIdle, _store, _before, _token, roleChat) =>
      Effect.gen(function* () {
        const admin = yield* Effect.promise(() => signIn(handler));
        const created = yield* Effect.promise(() =>
          send(handler, "POST", path, admin, { goal: "Compare outages", requestId: "settled" }),
        );
        const { taskId } = (yield* Effect.promise(() => created.json())) as { taskId: string };
        yield* awaitIdle(taskId);
        const before = yield* Effect.promise(async () =>
          decodeGoal(await (await send(handler, "GET", `${path}/${taskId}`, admin)).json()),
        );
        expect(before.status).toBe("completed");
        expect(before.draft).toBeUndefined();
        yield* Effect.promise(() =>
          send(handler, "POST", chatPath, admin, {
            kind: "question",
            requestId: "settled-follow-up",
            roleId: "root",
            task: { taskId },
            text: "把验收标准改成附数据来源。",
          }),
        );
        yield* roleChat().awaitIdle;
        const after = yield* Effect.promise(async () =>
          decodeGoal(await (await send(handler, "GET", `${path}/${taskId}`, admin)).json()),
        );
        expect(after.status).toBe("completed");
        expect(after.draft).toBeUndefined();
        expect(after.goal).toBe(before.goal);
        expect(calls).toEqual(["plan", "leaf", "synthesis", "role-question"]);
        // The Router answers normally instead of attempting a doomed draft update.
        const reply = (yield* Effect.promise(() => readProjectChat(handler, admin))).at(-1)!;
        expect(reply).toMatchObject({ kind: "role_reply", text: "该任务已交付。" });
      }),
    {
      roleChat: true,
      roleAnswer: () => ({
        answer: "该任务已交付。",
        action: { kind: "draft", acceptance: "不该生效" },
      }),
    },
  );
});

it.effect("an anchored root follow-up updates the seeded draft in place", () => {
  return withServer(
    (handler, calls, _idle, _store, _before, _token, roleChat) =>
      Effect.gen(function* () {
        const admin = yield* Effect.promise(() => signIn(handler));
        const created = yield* Effect.promise(() =>
          send(handler, "POST", `${path}/drafts`, admin, {
            requestId: "anchored-draft",
            goal: "整理年报要点",
            deliverable: "管理层要点清单",
            acceptance: "覆盖全部章节",
          }),
        );
        expect(created.status).toBe(200);
        const { taskId } = (yield* Effect.promise(() => created.json())) as { taskId: string };
        yield* Effect.promise(() =>
          send(handler, "POST", chatPath, admin, {
            kind: "question",
            requestId: "anchored-draft-follow-up",
            roleId: "root",
            task: { taskId },
            text: "验收标准改成附数据来源。",
          }),
        );
        yield* roleChat().awaitIdle;
        const after = yield* Effect.promise(async () =>
          decodeGoal(await (await send(handler, "GET", `${path}/${taskId}`, admin)).json()),
        );
        // The anchored follow-up overlays only the changed constraint onto the
        // same draft; it never starts execution or rewrites the goal.
        expect(after.status).toBe("draft");
        expect(after.draft).toMatchObject({
          goal: "整理年报要点",
          acceptance: "覆盖全部章节并附数据来源",
        });
        const reply = (yield* Effect.promise(() => readProjectChat(handler, admin))).at(-1)!;
        expect(reply).toMatchObject({
          kind: "role_reply",
          taskId,
          text: expect.stringContaining("已更新任务草稿"),
        });
        expect(calls).toEqual(["role-question"]);
      }),
    {
      roleChat: true,
      roleAnswer: () => ({
        answer: "好的，已按要求修改。",
        action: { kind: "draft", acceptance: "覆盖全部章节并附数据来源" },
      }),
    },
  );
});

it.effect("keeps project chat free of direct-adjustment candidates", () => {
  return withServer(
    (handler, calls, _idle, _store, _before, _token, roleChat) =>
      Effect.gen(function* () {
        const admin = yield* Effect.promise(() => signIn(handler));
        yield* Effect.promise(() =>
          send(handler, "POST", chatPath, admin, {
            kind: "question",
            requestId: "project-suggestions",
            roleId: "root",
            text: "两个任务的研究口径都改成年报吧。",
          }),
        );
        yield* roleChat().awaitIdle;
        const messages = yield* Effect.promise(() => readProjectChat(handler, admin));
        const reply = messages.at(-1)!;
        // A project message never carries a per-task adjustment candidate: those
        // actions belong to the task, so the answer stays plain discussion.
        expect(reply).toMatchObject({ kind: "role_reply", text: "逐任务列出建议，请逐项确认。" });
        expect(reply).not.toHaveProperty("action");
        expect(calls).toEqual(["role-question"]);
      }),
    {
      roleChat: true,
      roleAnswer: () => ({
        answer: "逐任务列出建议，请逐项确认。",
        action: {
          kind: "suggestions",
          items: [
            {
              taskId: "task-a",
              stepId: "research",
              target: "改用公开年报作为资料来源",
              source: "本次讨论",
            },
            { taskId: "task-b", target: "同样改用公开年报", source: "待核查" },
          ],
        },
      }),
    },
  );
});

it.effect("starts a draft only from the confirmed current preview, exactly once", () => {
  const taskPrompts: { stage: string; prompt: string }[] = [];
  let database: Parameters<typeof openGoalStore>[0] | undefined;
  return withServer(
    (handler, calls, awaitIdle) =>
      Effect.gen(function* () {
        const admin = yield* Effect.promise(() => signIn(handler));
        const draft = {
          requestId: "draft-1",
          goal: "Assess the outage",
          audience: "Executives",
        };
        const { taskId } = yield* Effect.promise(async () => {
          const [first, duplicate] = await Promise.all([
            send(handler, "POST", `${path}/drafts`, admin, draft),
            send(handler, "POST", `${path}/drafts`, admin, draft),
          ]);
          expect(first.status).toBe(200);
          const receipt = (await first.json()) as { taskId: string };
          expect(await duplicate.json()).toEqual(receipt);
          return receipt;
        });
        const taskPath = `${path}/${taskId}`;
        const read = () =>
          Effect.promise(async () =>
            decodeGoal(await (await send(handler, "GET", taskPath, admin)).json()),
          );
        const post = (suffix: string, body: unknown) =>
          Effect.promise(() => send(handler, "POST", `${taskPath}/${suffix}`, admin, body));
        expect(yield* read()).toMatchObject({
          status: "draft",
          draft: { goal: "Assess the outage", audience: "Executives" },
        });
        expect(calls).toEqual([]);

        expect((yield* post("preview", {})).status).toBe(202);
        yield* awaitIdle(taskId);
        const first = yield* read();
        expect(first.status).toBe("awaiting_start");
        expect(first.steps).toMatchObject([
          { id: "leaf", nodeId: "leaf", expectedOutput: "Evidence", status: "pending" },
        ]);
        const firstVersion = first.execution!.workflowVersionId!;
        expect(calls).toEqual(["plan"]);
        expect(taskPrompts.find(({ stage }) => stage === "plan")?.prompt).toContain("Executives");

        const edited = yield* post("draft", {
          goal: "Assess the outage",
          audience: "Executives",
          deliverable: "One-page brief",
        });
        expect(edited.status).toBe(200);
        expect(yield* read()).toMatchObject({ status: "draft", steps: [] });
        const stale = yield* post("start", { requestId: "start-old", planVersionId: firstVersion });
        expect(stale.status).toBe(409);
        expect(yield* Effect.promise(() => stale.json())).toMatchObject({
          error: { code: "plan_version_stale" },
        });

        expect((yield* post("preview", {})).status).toBe(202);
        yield* awaitIdle(taskId);
        const second = yield* read();
        expect(second.status).toBe("awaiting_start");
        const secondVersion = second.execution!.workflowVersionId!;
        expect(secondVersion).not.toBe(firstVersion);
        expect(calls).toEqual(["plan", "plan"]);

        yield* Effect.promise(async () => {
          await expect
            .poll(() => {
              try {
                database!.exec(`INSERT INTO workbench_organization_revisions
          SELECT team_id, 2, snapshot, saved_by FROM workbench_organization_revisions
          WHERE team_id = 'team-1' AND revision = 1`);
                return true;
              } catch (error) {
                if (error instanceof Error && error.message === "database is locked") return false;
                throw error;
              }
            })
            .toBe(true);
        });
        const outdated = yield* post("start", {
          requestId: "start-outdated",
          planVersionId: secondVersion,
        });
        expect(outdated.status).toBe(409);
        expect(yield* Effect.promise(() => outdated.json())).toMatchObject({
          error: { code: "organization_changed" },
        });
        expect((yield* read()).status).toBe("awaiting_start");
        expect(calls).toEqual(["plan", "plan"]);

        expect((yield* post("preview", {})).status).toBe(202);
        yield* awaitIdle(taskId);
        const current = (yield* read()).execution!.workflowVersionId!;
        expect(current).not.toBe(secondVersion);
        const confirm = { requestId: "start-current", planVersionId: current };
        const [accepted, repeated] = yield* Effect.all(
          [post("start", confirm), post("start", confirm)],
          { concurrency: 2 },
        );
        expect(accepted.status).toBe(202);
        expect(repeated.status).toBe(202);
        const receipt = yield* Effect.promise(() => accepted.json());
        expect(yield* Effect.promise(() => repeated.json())).toEqual(receipt);
        expect(receipt).toMatchObject({ taskId, planVersionId: current });
        yield* awaitIdle(taskId);
        const done = yield* read();
        expect(done.status).toBe("completed");
        expect(done.execution!.workflowVersionId).toBe(current);
        expect(done.startConfirmation).toMatchObject({
          planVersionId: current,
          actorId: "reusable-dev-token",
        });
        expect(calls).toEqual(["plan", "plan", "leaf", "synthesis"]);
        const again = yield* post("start", { requestId: "start-again", planVersionId: current });
        expect(again.status).toBe(202);
        yield* awaitIdle(taskId);
        expect(calls).toEqual(["plan", "plan", "leaf", "synthesis"]);
      }),
    {
      taskPrompts,
      prepareDatabase: (db) => {
        database = db;
      },
    },
  );
});

it.effect(
  "resumes a confirmed draft after restart along the locked preview without replanning",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "workbench-draft-start-" });
        const dbPath = `${directory}/workbench.sqlite`;
        const agentRequests = new Map<string, string>();
        const leafStarted = yield* Deferred.make<void>();
        const { taskId, planVersionId } = yield* withServer(
          (handler, calls, awaitIdle) =>
            Effect.gen(function* () {
              const admin = yield* Effect.promise(() => signIn(handler));
              const { taskId } = (yield* Effect.promise(async () =>
                (
                  await send(handler, "POST", `${path}/drafts`, admin, {
                    requestId: "draft-restart",
                    goal: "Assess the outage",
                  })
                ).json(),
              )) as { taskId: string };
              const taskPath = `${path}/${taskId}`;
              yield* Effect.promise(() => send(handler, "POST", `${taskPath}/preview`, admin, {}));
              yield* awaitIdle(taskId);
              const preview = decodeGoal(
                yield* Effect.promise(async () =>
                  (await send(handler, "GET", taskPath, admin)).json(),
                ),
              );
              const planVersionId = preview.execution!.workflowVersionId!;
              const started = yield* Effect.promise(() =>
                send(handler, "POST", `${taskPath}/start`, admin, {
                  requestId: "start-before-restart",
                  planVersionId,
                }),
              );
              expect(started.status).toBe(202);
              yield* Deferred.await(leafStarted);
              expect(calls).toEqual(["plan", "leaf"]);
              return { taskId, planVersionId };
            }),
          {
            dbPath,
            agentRequests,
            beforeLeafResult: () =>
              Deferred.succeed(leafStarted, undefined).pipe(Effect.andThen(Effect.never)),
          },
        );
        yield* withServer(
          (handler, calls, awaitIdle) =>
            Effect.gen(function* () {
              const admin = yield* Effect.promise(() => signIn(handler));
              yield* awaitIdle(taskId);
              const taskPath = `${path}/${taskId}`;
              const repeated = yield* Effect.promise(() =>
                send(handler, "POST", `${taskPath}/start`, admin, {
                  requestId: "start-before-restart",
                  planVersionId,
                }),
              );
              expect(repeated.status).toBe(202);
              yield* awaitIdle(taskId);
              const done = decodeGoal(
                yield* Effect.promise(async () =>
                  (await send(handler, "GET", taskPath, admin)).json(),
                ),
              );
              expect(done.status).toBe("completed");
              expect(done.execution!.workflowVersionId).toBe(planVersionId);
              expect(done.steps).toMatchObject([{ id: "leaf", attempt: 1, status: "succeeded" }]);
              expect(calls).not.toContain("plan");
              expect(calls.filter((stage) => stage === "leaf").length).toBeLessThanOrEqual(1);
            }),
          { dbPath, reopen: true, agentRequests },
        );
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
);

it.effect("keeps a draft editable after the planner asks for clarification", () =>
  withServer(
    (handler, calls, awaitIdle) =>
      Effect.gen(function* () {
        const admin = yield* Effect.promise(() => signIn(handler));
        const { taskId } = (yield* Effect.promise(async () =>
          (
            await send(handler, "POST", `${path}/drafts`, admin, {
              requestId: "draft-question",
              goal: "Assess the outage",
            })
          ).json(),
        )) as { taskId: string };
        const taskPath = `${path}/${taskId}`;
        const read = () =>
          Effect.promise(async () =>
            decodeGoal(await (await send(handler, "GET", taskPath, admin)).json()),
          );
        expect(
          (yield* Effect.promise(() =>
            send(handler, "POST", `${taskPath}/messages`, admin, {
              requestId: "too-early",
              text: "Hello",
            }),
          )).status,
        ).toBe(409);
        yield* Effect.promise(() => send(handler, "POST", `${taskPath}/preview`, admin, {}));
        yield* awaitIdle(taskId);
        expect(yield* read()).toMatchObject({ status: "waiting_input", message: "Which region?" });
        const edited = yield* Effect.promise(() =>
          send(handler, "POST", `${taskPath}/draft`, admin, {
            goal: "Assess the outage",
            materialScope: "EU region incident reports",
          }),
        );
        expect(edited.status).toBe(200);
        yield* Effect.promise(() => send(handler, "POST", `${taskPath}/preview`, admin, {}));
        yield* awaitIdle(taskId);
        const preview = yield* read();
        expect(preview).toMatchObject({ taskId, status: "awaiting_start" });
        expect(preview.goal).toContain("Material scope: EU region incident reports");
        expect(calls).toEqual(["plan", "plan"]);
      }),
    { question: true },
  ),
);

it.effect(
  "retains an edit submitted while the preview is planning and never adopts the stale preview",
  () => {
    const taskPrompts: { stage: string; prompt: string }[] = [];
    const release = { current: undefined as Deferred.Deferred<void> | undefined };
    return withServer(
      (handler, calls, awaitIdle, store) =>
        Effect.gen(function* () {
          const admin = yield* Effect.promise(() => signIn(handler));
          const { taskId } = (yield* Effect.promise(async () =>
            (
              await send(handler, "POST", `${path}/drafts`, admin, {
                requestId: "draft-race",
                goal: "Assess the outage",
              })
            ).json(),
          )) as { taskId: string };
          const taskPath = `${path}/${taskId}`;
          const read = () =>
            Effect.promise(async () =>
              decodeGoal(await (await send(handler, "GET", taskPath, admin)).json()),
            );
          const releasePlan = yield* Deferred.make<void>();
          release.current = releasePlan;
          expect(
            (yield* Effect.promise(() => send(handler, "POST", `${taskPath}/preview`, admin, {})))
              .status,
          ).toBe(202);
          yield* Effect.promise(() =>
            expect
              .poll(() => {
                try {
                  return store().get(taskId).status;
                } catch (error) {
                  if (error instanceof Error && error.message === "database is locked") return "";
                  throw error;
                }
              })
              .toBe("planning"),
          );
          const edited = yield* Effect.promise(() =>
            send(handler, "POST", `${taskPath}/draft`, admin, {
              goal: "Assess the outage",
              deliverable: "One-page brief",
            }),
          );
          expect(edited.status).toBe(200);
          yield* Deferred.succeed(releasePlan, void 0);
          yield* awaitIdle(taskId);
          const stale = yield* read();
          expect(stale.status).toBe("draft");
          expect(stale.steps).toEqual([]);
          expect(stale.execution?.workflowVersionId).toBeUndefined();
          expect(stale.draft).toMatchObject({
            goal: "Assess the outage",
            deliverable: "One-page brief",
          });
          expect(calls).toEqual(["plan"]);
          expect(taskPrompts.filter(({ stage }) => stage === "plan")).toHaveLength(1);

          expect(
            (yield* Effect.promise(() => send(handler, "POST", `${taskPath}/preview`, admin, {})))
              .status,
          ).toBe(202);
          yield* awaitIdle(taskId);
          const current = yield* read();
          expect(current.status).toBe("awaiting_start");
          expect(taskPrompts.at(-1)?.prompt).toContain("One-page brief");
          const started = yield* Effect.promise(() =>
            send(handler, "POST", `${taskPath}/start`, admin, {
              requestId: "start-race",
              planVersionId: current.execution!.workflowVersionId!,
            }),
          );
          expect(started.status).toBe(202);
          yield* awaitIdle(taskId);
          expect((yield* read()).status).toBe("completed");
          expect(calls).toEqual(["plan", "plan", "leaf", "synthesis"]);
        }),
      {
        taskPrompts,
        beforePlanResult: Effect.suspend(() => Deferred.await(release.current!)),
      },
    );
  },
);

it.effect(
  "carries selected materials into the draft preview and refuses to start after the materials change",
  () =>
    withServer((handler, calls, awaitIdle) =>
      Effect.gen(function* () {
        const admin = yield* Effect.promise(() => signIn(handler));
        const uploaded = yield* Effect.promise(() =>
          handler(
            new Request("http://127.0.0.1/api/workbench/projects/project-1/materials", {
              method: "POST",
              headers: {
                cookie: admin,
                "content-type": "text/plain",
                "x-workbench-filename": "brief.txt",
                "idempotency-key": "draft-brief",
              },
              body: "private brief bytes",
            }),
          ),
        );
        expect(uploaded.status).toBe(201);
        const { material } = yield* Effect.promise(
          async () => (await uploaded.json()) as { material: { materialId: string } },
        );
        const restricted = yield* Effect.promise(async () => {
          const paired = await send(handler, "POST", "/api/auth/pairing-token", admin, {
            scopes: ["settings:write", "orchestration:read"],
          });
          return signIn(handler, ((await paired.json()) as { credential: string }).credential);
        });
        expect(
          yield* Effect.promise(
            async () =>
              (
                await send(handler, "POST", `${path}/drafts`, restricted, {
                  requestId: "draft-restricted",
                  goal: "Assess the outage",
                  materialIds: [material.materialId],
                })
              ).status,
          ),
        ).toBe(403);
        const created = yield* Effect.promise(async () =>
          (
            await send(handler, "POST", `${path}/drafts`, admin, {
              requestId: "draft-materials",
              goal: "Assess the outage",
              materialIds: [material.materialId],
            })
          ).json(),
        );
        expect(created).toMatchObject({ taskId: expect.any(String) });
        const { taskId } = created as { taskId: string };
        const taskPath = `${path}/${taskId}`;
        const read = () =>
          Effect.promise(async () =>
            decodeGoal(await (await send(handler, "GET", taskPath, admin)).json()),
          );
        expect(yield* read()).toMatchObject({
          status: "draft",
          materialIds: [material.materialId],
          draft: { materialIds: [material.materialId] },
        });

        expect(
          (yield* Effect.promise(() => send(handler, "POST", `${taskPath}/preview`, admin, {})))
            .status,
        ).toBe(202);
        yield* awaitIdle(taskId);
        const preview = yield* read();
        expect(preview.status).toBe("awaiting_start");
        const version = preview.execution!.workflowVersionId!;

        const edited = yield* Effect.promise(() =>
          send(handler, "POST", `${taskPath}/draft`, admin, { goal: "Assess the outage" }),
        );
        expect(edited.status).toBe(200);
        expect(yield* read()).toMatchObject({ status: "draft" });
        expect((yield* read()).materialIds).toBeUndefined();
        const stale = yield* Effect.promise(() =>
          send(handler, "POST", `${taskPath}/start`, admin, {
            requestId: "start-stale-materials",
            planVersionId: version,
          }),
        );
        expect(stale.status).toBe(409);
        expect(yield* Effect.promise(() => stale.json())).toMatchObject({
          error: { code: "plan_version_stale" },
        });

        expect(
          (yield* Effect.promise(() => send(handler, "POST", `${taskPath}/preview`, admin, {})))
            .status,
        ).toBe(202);
        yield* awaitIdle(taskId);
        const current = yield* read();
        const started = yield* Effect.promise(() =>
          send(handler, "POST", `${taskPath}/start`, admin, {
            requestId: "start-materials",
            planVersionId: current.execution!.workflowVersionId!,
          }),
        );
        expect(started.status).toBe(202);
        yield* awaitIdle(taskId);
        expect((yield* read()).status).toBe("completed");
        expect(calls).toEqual(["plan", "plan", "leaf", "synthesis"]);
      }),
    ),
);

it.effect("deletes unstarted drafts with and without a preview", () =>
  withServer((handler, calls, awaitIdle) =>
    Effect.gen(function* () {
      const admin = yield* Effect.promise(() => signIn(handler));
      const create = (requestId: string) =>
        Effect.promise(
          async () =>
            (await (
              await send(handler, "POST", `${path}/drafts`, admin, {
                requestId,
                goal: "Assess the outage",
              })
            ).json()) as { taskId: string },
        );
      const blank = yield* create("draft-blank");
      const previewed = yield* create("draft-previewed");
      yield* Effect.promise(() =>
        send(handler, "POST", `${path}/${previewed.taskId}/preview`, admin, {}),
      );
      yield* awaitIdle(previewed.taskId);
      for (const { taskId } of [blank, previewed]) {
        const removed = yield* Effect.promise(() =>
          send(handler, "DELETE", `${path}/${taskId}`, admin),
        );
        expect(removed.status).toBe(204);
        expect(
          (yield* Effect.promise(() => send(handler, "GET", `${path}/${taskId}`, admin))).status,
        ).toBe(404);
      }
      expect(calls).toEqual(["plan"]);
    }),
  ),
);

it.effect(
  "answers ordinary progress questions without retrying a failed goal while an explicit clarification still routes",
  () =>
    Effect.gen(function* () {
      {
        const failIndependent = true;
        yield* withServer(
          (handler, calls, awaitIdle) =>
            Effect.gen(function* () {
              const admin = yield* Effect.promise(() => signIn(handler));
              const read = (taskId: string) =>
                Effect.promise(async () =>
                  decodeGoal(await (await send(handler, "GET", `${path}/${taskId}`, admin)).json()),
                );
              const submit = (goal: string, requestId: string) =>
                Effect.promise(async () => {
                  const created = await send(handler, "POST", path, admin, { goal, requestId });
                  expect(created.status).toBe(200);
                  return ((await created.json()) as { taskId: string }).taskId;
                });
              const starts = (stage: string) => calls.filter((call) => call === stage).length;

              const failedTask = yield* submit("Investigate the outage", "failed-progress");
              yield* awaitIdle(failedTask);
              expect(yield* read(failedTask)).toMatchObject({ status: "failed" });
              const independents = starts("independent");
              expect(independents).toBe(1);
              yield* Effect.promise(() =>
                send(handler, "POST", `${path}/${failedTask}/messages`, admin, {
                  text: "现在的进度是什么？",
                  requestId: "progress-question",
                }),
              );
              yield* awaitIdle(failedTask);
              expect(starts("independent")).toBe(independents);
              expect(starts("leaf")).toBe(1);
              expect(yield* read(failedTask)).toMatchObject({ status: "failed" });
              const failedChat = yield* Effect.promise(() => readProjectChat(handler, admin));
              expect(failedChat).toContainEqual(
                expect.objectContaining({
                  taskId: failedTask,
                  kind: "user",
                  text: "现在的进度是什么？",
                }),
              );
              expect(failedChat).toContainEqual(
                expect.objectContaining({ taskId: failedTask, kind: "root_reply" }),
              );
            }),
          { review: true, failIndependent },
        );
      }
      {
        yield* withServer(
          (handler, calls, awaitIdle) =>
            Effect.gen(function* () {
              const admin = yield* Effect.promise(() => signIn(handler));
              const created = yield* Effect.promise(async () => {
                const response = await send(handler, "POST", path, admin, {
                  goal: "Prepare the budget brief",
                  requestId: "waiting-clarify",
                });
                expect(response.status).toBe(200);
                return ((await response.json()) as { taskId: string }).taskId;
              });
              yield* awaitIdle(created);
              const waiting = yield* Effect.promise(async () =>
                decodeGoal(await (await send(handler, "GET", `${path}/${created}`, admin)).json()),
              );
              expect(waiting).toMatchObject({ status: "waiting_input" });
              yield* Effect.promise(() =>
                send(handler, "POST", `${path}/${created}/messages`, admin, {
                  text: "用 2024 财年预算。",
                  requestId: "budget-clarification",
                }),
              );
              yield* awaitIdle(created);
              const completed = yield* Effect.promise(async () =>
                decodeGoal(await (await send(handler, "GET", `${path}/${created}`, admin)).json()),
              );
              expect(completed.status, JSON.stringify(completed.message ?? "")).toBe("completed");
              expect(completed.steps).toContainEqual(
                expect.objectContaining({
                  id: "leaf",
                  attempt: 1,
                  status: "succeeded",
                  clarifications: [expect.objectContaining({ answer: "用 2024 财年预算。" })],
                }),
              );
              expect(calls).toContain("clarification-answer");
            }),
          {
            goalOutput: (stage, prompt) =>
              stage === "clarification-answer"
                ? {
                    message: "Answered the fiscal year.",
                    answers: [{ stepId: "leaf", input: "用 2024 财年预算。" }],
                  }
                : stage === "leaf" &&
                    prompt.includes("Prepare the budget brief") &&
                    !prompt.includes("2024 财年预算")
                  ? { needsInput: true, text: "Which fiscal year should the brief use?" }
                  : undefined,
          },
        );
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("anchors a step-scoped ordinary question and its reply to the selected attempt", () =>
  withServer((handler, _calls, awaitIdle) =>
    Effect.gen(function* () {
      const admin = yield* Effect.promise(() => signIn(handler));
      const created = yield* Effect.promise(async () => {
        const response = await send(handler, "POST", path, admin, {
          goal: "Investigate the outage",
          requestId: "scoped-question",
        });
        expect(response.status).toBe(200);
        return ((await response.json()) as { taskId: string }).taskId;
      });
      yield* awaitIdle(created);
      const taskPath = `${path}/${created}`;
      yield* Effect.promise(() =>
        send(handler, "POST", `${taskPath}/messages`, admin, {
          text: "这一步用了哪些数据？",
          requestId: "step-question",
          focus: { stepId: "leaf", attempt: 1 },
        }),
      );
      yield* awaitIdle(created);
      const messages = yield* Effect.promise(() => readProjectChat(handler, admin));
      const anchored = messages.filter((message) => message.taskId === created);
      expect(anchored).toContainEqual(
        expect.objectContaining({
          kind: "user",
          text: "这一步用了哪些数据？",
          step: { id: "leaf", attempt: 1 },
        }),
      );
      expect(anchored).toContainEqual(
        expect.objectContaining({
          kind: "root_reply",
          step: { id: "leaf", attempt: 1 },
        }),
      );
      const conversation = yield* Effect.promise(async () =>
        decodeGoal(await (await send(handler, "GET", taskPath, admin)).json()),
      );
      expect(conversation.conversation).toContainEqual(
        expect.objectContaining({ role: "user", step: { id: "leaf", attempt: 1 } }),
      );
    }),
  ),
);

it.effect("rejects an unknown step focus and sends a real one into the root prompt", () => {
  const taskPrompts: { stage: string; prompt: string }[] = [];
  return withServer(
    (handler, _calls, awaitIdle) =>
      Effect.gen(function* () {
        const admin = yield* Effect.promise(() => signIn(handler));
        const created = yield* Effect.promise(async () => {
          const response = await send(handler, "POST", path, admin, {
            goal: "Investigate the outage",
            requestId: "focus-validation",
          });
          expect(response.status).toBe(200);
          return ((await response.json()) as { taskId: string }).taskId;
        });
        yield* awaitIdle(created);
        const before = yield* Effect.promise(() => readProjectChat(handler, admin));
        const rejected = yield* Effect.promise(() =>
          send(handler, "POST", `${path}/${created}/messages`, admin, {
            text: "这一步的情况？",
            requestId: "ghost-focus",
            focus: { stepId: "ghost", attempt: 1 },
          }),
        );
        expect(rejected.status).toBe(422);
        const staleAttempt = yield* Effect.promise(() =>
          send(handler, "POST", `${path}/${created}/messages`, admin, {
            text: "这一步的情况？",
            requestId: "stale-focus",
            focus: { stepId: "leaf", attempt: 9 },
          }),
        );
        expect(staleAttempt.status).toBe(422);
        expect(yield* Effect.promise(() => readProjectChat(handler, admin))).toEqual(before);
        yield* Effect.promise(() =>
          send(handler, "POST", `${path}/${created}/messages`, admin, {
            text: "这一步用了哪些数据？",
            requestId: "real-focus",
            focus: { stepId: "leaf", attempt: 1 },
          }),
        );
        yield* awaitIdle(created);
        const prompts = taskPrompts.filter((entry) => entry.stage === "message");
        expect(prompts).toHaveLength(1);
        expect(prompts[0]!.prompt).toContain('"stepId":"leaf"');
        expect(prompts[0]!.prompt).toContain("这一步用了哪些数据？");
        const messages = yield* Effect.promise(() => readProjectChat(handler, admin));
        const anchored = messages.filter((message) => message.taskId === created);
        expect(anchored).toContainEqual(
          expect.objectContaining({
            kind: "user",
            text: "这一步用了哪些数据？",
            step: { id: "leaf", attempt: 1 },
          }),
        );
        expect(anchored).toContainEqual(
          expect.objectContaining({
            kind: "root_reply",
            step: { id: "leaf", attempt: 1 },
          }),
        );
      }),
    { taskPrompts },
  );
});

it.effect("accepts a project-scope question addressed to the organization's root node", () =>
  withServer(
    (handler, _calls, _idle, _store, _before, _token, roleChat) =>
      Effect.gen(function* () {
        const admin = yield* Effect.promise(() => signIn(handler));
        const submitted = yield* Effect.promise(async () => {
          const response = await send(handler, "POST", chatPath, admin, {
            kind: "question",
            requestId: "ask-project-root",
            roleId: "root",
            text: "项目整体进度如何？",
          });
          expect(response.status).toBe(202);
          return (await response.json()) as { messageId: string };
        });
        yield* roleChat().awaitIdle;
        const messages = yield* Effect.promise(() => readProjectChat(handler, admin));
        expect(messages).toContainEqual(
          expect.objectContaining({
            id: submitted.messageId,
            kind: "role_question",
            roleId: "root",
            roleName: "root",
            text: "项目整体进度如何？",
          }),
        );
        expect(messages).toContainEqual(
          expect.objectContaining({
            kind: "role_reply",
            roleId: "root",
            actorId: "root",
            questionId: submitted.messageId,
          }),
        );
        expect(messages.every((message) => message.taskId === undefined)).toBe(true);
      }),
    { roleChat: true },
  ),
);

it.effect("keeps each explicit draft separate and abandoning one leaves the other intact", () =>
  withServer((handler, calls, awaitIdle) =>
    Effect.gen(function* () {
      const admin = yield* Effect.promise(() => signIn(handler));
      const create = (requestId: string) =>
        Effect.promise(
          async () =>
            (await (
              await send(handler, "POST", `${path}/drafts`, admin, { requestId, goal: "" })
            ).json()) as { taskId: string },
        );
      const read = (taskId: string) =>
        Effect.promise(async () =>
          decodeGoal(await (await send(handler, "GET", `${path}/${taskId}`, admin)).json()),
        );
      const a = yield* create("new-task-a");
      yield* Effect.promise(() =>
        send(handler, "POST", `${path}/${a.taskId}/draft`, admin, { goal: "Assess the outage" }),
      );
      yield* Effect.promise(() => send(handler, "POST", `${path}/${a.taskId}/preview`, admin, {}));
      yield* awaitIdle(a.taskId);
      const before = yield* read(a.taskId);
      const b = yield* create("new-task-b");
      expect(b.taskId).not.toBe(a.taskId);
      expect(yield* read(b.taskId)).toMatchObject({ status: "draft", steps: [] });
      expect(
        (yield* Effect.promise(() => send(handler, "DELETE", `${path}/${b.taskId}`, admin))).status,
      ).toBe(204);
      const after = yield* read(a.taskId);
      expect(after).toMatchObject({
        status: "awaiting_start",
        execution: { workflowVersionId: before.execution!.workflowVersionId },
        draft: { goal: "Assess the outage" },
      });
      expect(after.conversation).toEqual(before.conversation);
      expect(after.steps).toEqual(before.steps);
      expect(after.startConfirmation).toBeUndefined();
      expect(calls).toEqual(["plan"]);
    }),
  ),
);

it.effect("projects first-plan launch progress from confirmation to a running agent", () => {
  return Effect.gen(function* () {
    const leafStarted = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    yield* withServer(
      (handler, _calls, awaitIdle) =>
        Effect.gen(function* () {
          const admin = yield* Effect.promise(() => signIn(handler));
          const created = yield* Effect.promise(() =>
            send(handler, "POST", `${path}/drafts`, admin, {
              requestId: "launch-draft",
              goal: "Assess the outage",
            }),
          );
          const { taskId } = (yield* Effect.promise(() => created.json())) as { taskId: string };
          const taskPath = `${path}/${taskId}`;
          const read = () =>
            Effect.promise(async () =>
              decodeGoal(await (await send(handler, "GET", taskPath, admin)).json()),
            );
          yield* Effect.promise(() => send(handler, "POST", `${taskPath}/preview`, admin, {}));
          yield* awaitIdle(taskId);
          const preview = yield* read();
          expect(preview.launchProgress).toBeUndefined();
          yield* Effect.promise(() =>
            send(handler, "POST", `${taskPath}/start`, admin, {
              requestId: "launch-start",
              planVersionId: preview.execution!.workflowVersionId!,
            }),
          );
          yield* Deferred.await(leafStarted);
          expect((yield* read()).launchProgress).toBe("running");
          yield* Deferred.succeed(release, undefined);
          yield* awaitIdle(taskId);
          const done = yield* read();
          expect(done.status).toBe("completed");
          expect(done.launchProgress).toBeUndefined();
        }),
      {
        beforeLeafResult: () =>
          Deferred.succeed(leafStarted, undefined).pipe(Effect.andThen(Deferred.await(release))),
      },
    );
  });
});

it.effect("projects an authenticated restore receipt before the old provider turn has ended", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const stopping = yield* Deferred.make<Parameters<WorkflowAgents["Service"]["interrupt"]>[0]>();
    const release = yield* Deferred.make<void>();
    let leafOutputs = 0;
    yield* withServer(
      (handler, calls, awaitIdle) =>
        Effect.gen(function* () {
          const admin = yield* Effect.promise(() => signIn(handler));
          const created = yield* Effect.promise(async () => {
            const response = await send(handler, "POST", path, admin, {
              goal: "Assess the outage",
              requestId: "restore-http-create",
            });
            expect(response.status).toBe(200);
            return (await response.json()) as { taskId: string };
          });
          const taskPath = `${path}/${created.taskId}`;
          const read = () =>
            Effect.promise(async () =>
              decodeGoal(await (await send(handler, "GET", taskPath, admin)).json()),
            );
          yield* Deferred.await(started);
          const old = yield* read();
          const changing = send(handler, "POST", `${taskPath}/task-changes`, admin, {
            requestId: "restore-http-pause",
            text: "缩短分析步骤",
            materialIds: [],
          });
          expect(yield* Deferred.await(stopping)).toMatchObject({
            threadId: "thread-leaf",
            turnId: expect.any(String),
          });
          const changeReceipt = yield* Effect.promise(() => changing);
          expect(changeReceipt.status).toBe(202);
          expect(yield* Effect.promise(() => changeReceipt.json())).toMatchObject({
            pause: "pausing",
          });
          const cancel = () =>
            Effect.promise(async () => {
              const response = await send(
                handler,
                "POST",
                `${taskPath}/task-changes/cancel`,
                admin,
                {
                  requestId: "restore-http-cancel",
                },
              );
              expect(response.status).toBe(202);
              return await response.json();
            });
          expect(yield* cancel()).toMatchObject({ restored: false, restoring: true });
          const pausedMessage = yield* Effect.promise(() =>
            send(handler, "POST", `${taskPath}/messages`, admin, {
              requestId: "restore-http-paused-message",
              text: "请重做当前步骤",
              focus: { stepId: "leaf", attempt: 1 },
            }),
          );
          expect(pausedMessage.status).toBe(409);
          expect(yield* Effect.promise(() => pausedMessage.json())).toMatchObject({
            error: { code: "replan_paused" },
          });
          const revision = yield* Effect.promise(() =>
            send(handler, "POST", `${taskPath}/task-changes`, admin, {
              requestId: "restore-http-competing-revision",
              text: "再次修改分析步骤",
              materialIds: [],
            }),
          );
          expect(revision.status).toBe(409);
          expect(yield* Effect.promise(() => revision.json())).toMatchObject({
            error: { code: "replan_restoring" },
          });
          expect(yield* read()).toMatchObject({
            status: "replanning",
            taskReplan: { pause: "pausing", restore: { requestId: "restore-http-cancel" } },
          });
          expect(calls.filter((stage) => stage === "leaf")).toHaveLength(1);
          yield* Deferred.succeed(release, undefined);
          yield* awaitIdle(created.taskId);
          const restored = yield* read();
          expect(restored.taskReplan).toBeUndefined();
          expect(restored.execution?.workflowVersionId).toBe(old.execution?.workflowVersionId);
          expect(restored.steps).toMatchObject([
            { id: "leaf", attempt: 2, output: expect.stringContaining("Output from attempt 2") },
          ]);
          expect(calls.filter((stage) => stage === "leaf")).toHaveLength(2);
          expect(yield* cancel()).toMatchObject({ restored: true, restoring: false });
        }).pipe(Effect.ensuring(Deferred.succeed(release, undefined))),
      {
        goalOutput: (stage) =>
          stage === "leaf"
            ? { needsInput: false, text: `Output from attempt ${++leafOutputs}` }
            : undefined,
        beforeLeafResult: () =>
          Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release))),
        interrupt: (target) =>
          Deferred.succeed(stopping, target).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as("stopped" as const),
          ),
      },
    );
  }),
);

it.effect("confirms the locked replanned version over authenticated HTTP exactly once", () =>
  withServer(
    (handler, _calls, awaitIdle) =>
      Effect.gen(function* () {
        const admin = yield* Effect.promise(() => signIn(handler));
        const read = () =>
          Effect.promise(async () => {
            const response = await send(handler, "GET", `${path}/${taskId}`, admin);
            expect(response.status).toBe(200);
            return decodeGoal(await response.json());
          });
        const createdAt = yield* Effect.promise(async () => {
          const response = await send(handler, "POST", path, admin, {
            goal: "Prepare a budget review",
            requestId: "replan-http-source",
          });
          expect(response.status).toBe(200);
          return ((await response.json()) as { taskId: string }).taskId;
        });
        const taskId = createdAt;
        yield* awaitIdle(taskId);
        expect(yield* read()).toMatchObject({ status: "waiting_input" });
        // An unauthenticated caller cannot lock anything.
        expect(
          yield* Effect.promise(() =>
            send(handler, "POST", `${path}/${taskId}/task-changes/confirm`, "", {
              requestId: "anonymous",
              planVersionId: "goal-plan/unknown",
            }),
          ),
        ).toMatchObject({ status: 401 });

        expect(
          yield* Effect.promise(() =>
            send(handler, "POST", `${path}/${taskId}/task-changes`, admin, {
              requestId: "replan-http-change",
              text: "只做研究",
              materialIds: [],
            }),
          ),
        ).toMatchObject({ status: 202 });
        yield* awaitIdle(taskId);
        const planned = yield* read();
        expect(planned.taskReplan).toMatchObject({ preview: { status: "ready" } });
        const versionId = planned.taskReplan!.preview!.planVersionId!;

        yield* Effect.promise(async () => {
          const confirmed = await send(
            handler,
            "POST",
            `${path}/${taskId}/task-changes/confirm`,
            admin,
            {
              requestId: "replan-http-confirm",
              planVersionId: versionId,
            },
          );
          expect(confirmed.status).toBe(202);
          expect(await confirmed.json()).toMatchObject({
            taskId,
            planVersionId: versionId,
            launch: "stopping",
          });
        });
        yield* awaitIdle(taskId);
        const after = yield* read();
        expect(after.taskReplan).toBeUndefined();
        expect(after.rounds).toHaveLength(1);
        expect(after.execution!.workflowVersionId).toBe(versionId);
        expect(after.steps).toMatchObject([{ id: "leaf", attempt: 2 }]);
        // The ended round is readable read-only over the same authenticated boundary.
        const archivedRoundId = after.rounds![0]!.roundId;
        yield* Effect.promise(async () => {
          const response = await send(
            handler,
            "GET",
            `${path}/${taskId}/rounds/${archivedRoundId}`,
            admin,
          );
          expect(response.status).toBe(200);
          const history = await response.json();
          expect(history).toMatchObject({
            steps: [{ id: "leaf", attempt: 1 }],
            detail: { completedSteps: 0, totalSteps: 1 },
          });
          // Internal delivery blocks never cross the public boundary.
          expect(JSON.stringify(history)).not.toContain('"blocks"');
        });
        expect(
          yield* Effect.promise(() =>
            send(handler, "GET", `${path}/${taskId}/rounds/${archivedRoundId}`, ""),
          ),
        ).toMatchObject({ status: 401 });
        // A round id from this task is refused when probed through another task.
        const otherTaskId = yield* Effect.promise(async () => {
          const response = await send(handler, "POST", path, admin, {
            goal: "Prepare another budget review",
            requestId: "replan-http-other",
          });
          expect(response.status).toBe(200);
          return ((await response.json()) as { taskId: string }).taskId;
        });
        yield* awaitIdle(otherTaskId);
        expect(
          yield* Effect.promise(() =>
            send(handler, "GET", `${path}/${otherTaskId}/rounds/${archivedRoundId}`, admin),
          ),
        ).toMatchObject({ status: 404 });
        // Replaying the same authorization returns the started receipt, not a new round.
        yield* Effect.promise(async () => {
          const replay = await send(
            handler,
            "POST",
            `${path}/${taskId}/task-changes/confirm`,
            admin,
            {
              requestId: "replan-http-confirm",
              planVersionId: versionId,
            },
          );
          expect(replay.status).toBe(202);
          expect(await replay.json()).toMatchObject({
            planVersionId: versionId,
            launch: "started",
          });
        });
        yield* awaitIdle(taskId);
        expect((yield* read()).rounds).toHaveLength(1);
      }),
    {
      goalOutput: (stage) =>
        stage === "plan"
          ? {
              message: "Leaf work",
              needsInput: false,
              steps: [
                {
                  id: "leaf",
                  nodeId: "leaf",
                  input: "Work on the leaf",
                  dependsOn: [],
                  expectedOutput: "leaf output",
                  taskType: "leaf",
                },
              ],
            }
          : stage === "replan"
            ? {
                message: "Research only",
                needsInput: false,
                steps: [
                  {
                    id: "leaf",
                    nodeId: "leaf",
                    input: "Work on the leaf again",
                    dependsOn: [],
                    expectedOutput: "leaf output",
                    taskType: "leaf",
                  },
                ],
              }
            : stage === "leaf"
              ? { needsInput: true, text: "Which budget?" }
              : undefined,
    },
  ),
);

it.effect(
  "carries the locked old and promoted replan materials into the first new dispatch",
  () => {
    const taskPrompts: { stage: string; prompt: string }[] = [];
    return withServer(
      (handler, _calls, awaitIdle, persisted) =>
        Effect.gen(function* () {
          const admin = yield* Effect.promise(() => signIn(handler));
          const upload = (key: string, body: string) =>
            Effect.promise(async () => {
              const response = await handler(
                new Request("http://127.0.0.1/api/workbench/projects/project-1/materials", {
                  method: "POST",
                  headers: {
                    cookie: admin,
                    "content-type": "text/plain",
                    "x-workbench-filename": `${key}.txt`,
                    "idempotency-key": key,
                  },
                  body,
                }),
              );
              expect(response.status).toBe(201);
              return ((await response.json()) as { material: { materialId: string } }).material
                .materialId;
            });
          const oldMaterial = yield* upload("replan-old", "old brief");
          const promotedA = yield* upload("replan-promoted-a", "promoted A brief");
          const promotedB = yield* upload("replan-promoted-b", "promoted B brief");
          const planningOnlyA = yield* upload("replan-planning-a", "planning only A");
          const planningOnlyB = yield* upload("replan-planning-b", "planning only B");
          const unselected = yield* upload("replan-unselected", "unselected brief");
          const created = yield* Effect.promise(async () => {
            const response = await send(handler, "POST", path, admin, {
              goal: "Prepare a budget review",
              requestId: "replan-materials",
              materialIds: [oldMaterial],
            });
            expect(response.status).toBe(200);
            return (await response.json()) as { taskId: string };
          });
          const { taskId } = created;
          yield* awaitIdle(taskId);
          const read = () =>
            Effect.promise(async () =>
              decodeGoal(await (await send(handler, "GET", `${path}/${taskId}`, admin)).json()),
            );
          const beforeChange = yield* read();
          expect(beforeChange.materialIds).toEqual([oldMaterial]);
          expect(beforeChange.status).toBe("waiting_review");
          const originalChange = {
            requestId: "replan-materials-change-a",
            text: "先做人审",
            materialIds: [promotedA],
            planningMaterialIds: [planningOnlyA],
          };
          const accepted = yield* Effect.promise(async () => {
            const response = await send(
              handler,
              "POST",
              `${path}/${taskId}/task-changes`,
              admin,
              originalChange,
            );
            expect(response.status).toBe(202);
            return response.json();
          });
          yield* awaitIdle(taskId);
          expect(
            yield* Effect.promise(() =>
              send(handler, "POST", `${path}/${taskId}/task-changes`, admin, {
                requestId: "replan-materials-change-b",
                text: "只做研究",
                materialIds: [promotedB],
                planningMaterialIds: [planningOnlyB],
              }),
            ),
          ).toMatchObject({ status: 202 });
          yield* awaitIdle(taskId);
          const planned = yield* read();
          const versionId = planned.taskReplan!.preview!.planVersionId!;
          yield* Effect.promise(async () => {
            const replay = await send(
              handler,
              "POST",
              `${path}/${taskId}/task-changes`,
              admin,
              originalChange,
            );
            expect(replay.status).toBe(202);
            expect(await replay.json()).toEqual(accepted);
            const changed = await send(handler, "POST", `${path}/${taskId}/task-changes`, admin, {
              ...originalChange,
              planningMaterialIds: [planningOnlyB],
            });
            expect(changed.status).toBe(409);
            expect(await changed.json()).toMatchObject({ error: { code: "idempotency_conflict" } });
          });
          const overLimit = yield* Effect.promise(() =>
            send(handler, "POST", `${path}/${taskId}/task-changes`, admin, {
              requestId: "replan-materials-over-limit",
              text: "继续修改",
              planningMaterialIds: Array.from({ length: 18 }, (_, index) => `draft-file-${index}`),
            }),
          );
          expect(overLimit.status).toBe(422);
          expect((yield* read()).taskReplan?.preview?.planVersionId).toBe(versionId);
          const other = yield* Effect.promise(async () => {
            const paired = await send(handler, "POST", "/api/auth/pairing-token", admin, {
              scopes: ["settings:write", "orchestration:operate"],
            });
            expect(paired.status).toBe(200);
            return signIn(handler, ((await paired.json()) as { credential: string }).credential);
          });
          const denied = yield* Effect.promise(() =>
            send(handler, "POST", `${path}/${taskId}/task-changes/confirm`, other, {
              requestId: "replan-other-confirm",
              planVersionId: versionId,
            }),
          );
          expect(denied.status).toBe(404);
          const unchanged = yield* read();
          expect(unchanged.taskReplan?.confirmation).toBeUndefined();
          expect(unchanged.rounds).toBeUndefined();

          yield* Effect.promise(async () => {
            const response = await send(
              handler,
              "POST",
              `${path}/${taskId}/task-changes/confirm`,
              admin,
              { requestId: "replan-materials-confirm", planVersionId: versionId },
            );
            expect(response.status).toBe(202);
          });
          yield* awaitIdle(taskId);
          const after = yield* read();
          expect([...(after.materialIds ?? [])].sort()).toEqual(
            [oldMaterial, promotedA, promotedB].sort(),
          );
          expect(after.materialIds).not.toContain(unselected);
          yield* Effect.promise(async () => {
            const plan = await send(
              handler,
              "GET",
              `${path}/${taskId}/plan?versionId=${encodeURIComponent(versionId)}`,
              admin,
            );
            expect(plan.status).toBe(200);
            const planBody = (await plan.json()) as { materialIds: string[] };
            expect(planBody.materialIds.sort()).toEqual([oldMaterial, promotedA, promotedB].sort());
          });
          expect(
            [
              ...(persisted().leafActivity(taskId, "research", 2)?.activity.materialIds ?? []),
            ].sort(),
          ).toEqual([oldMaterial, promotedA, promotedB].sort());
          const planningPrompts = taskPrompts
            .filter(({ stage }) => stage === "replan")
            .map(({ prompt }) => prompt);
          expect(planningPrompts).toHaveLength(2);
          expect(planningPrompts[0]).toContain(promotedA);
          expect(planningPrompts[0]).toContain(planningOnlyA);
          const latestPlanningPrompt = planningPrompts.at(-1)!;
          expect(latestPlanningPrompt).toContain(promotedA);
          expect(latestPlanningPrompt).toContain(promotedB);
          expect(latestPlanningPrompt).toContain(planningOnlyB);
          expect(latestPlanningPrompt).not.toContain(planningOnlyA);
          expect(latestPlanningPrompt).not.toContain(unselected);
        }),
      {
        taskPrompts,
        review: true,
        goalOutput: (stage) =>
          stage === "leaf" || stage === "research"
            ? { needsInput: false, text: "Leaf evidence" }
            : stage === "plan" || stage === "replan"
              ? {
                  message: "Leaf work",
                  needsInput: false,
                  steps: [
                    {
                      id: "research",
                      nodeId: explicitReview.ownerNodeId,
                      input: stage === "replan" ? "Audit the leaf" : "Work on the leaf",
                      dependsOn: [],
                      expectedOutput: "leaf output",
                      taskType: "research",
                    },
                  ],
                }
              : undefined,
      },
    );
  },
);
