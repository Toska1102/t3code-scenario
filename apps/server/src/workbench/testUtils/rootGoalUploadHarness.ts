import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { SqliteWorkbenchStore } from "@t3tools/workbench-adapters";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  EnvironmentHttpApi,
  OrchestrationV2Run,
  ProjectId,
  WorkbenchGoalPlan,
  type ChatAttachment,
  type MessageId,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as SqlClient from "effect/sql/SqlClient";

import { resolveAttachmentPathById } from "../../attachmentStore.ts";
import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as AuthHttp from "../../auth/http.ts";
import * as AgentDeltas from "../t3AgentDeltaFile.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { ThreadIssueService } from "../../orchestration-v2/ThreadIssueService.ts";
import { ThreadLaunchService } from "../../orchestration-v2/ThreadLaunchService.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import { PeerLinks } from "../../peer/PeerLinks.ts";
import { PeerMcpClient } from "../../peer/PeerMcpClient.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import { ProjectService } from "../../project/ProjectService.ts";
import { ProviderRegistry } from "../../provider/ProviderRegistry.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import * as WorkflowAgentThreads from "../../workflows/WorkflowAgentThreads.ts";
import { unavailable, WorkflowForge } from "../../workflows/WorkflowForge.ts";
import * as GoalStore from "../WorkbenchGoalStore.ts";
import * as Goals from "../WorkbenchGoals.ts";
import * as GoalExecution from "../WorkbenchGoalExecution.ts";
import * as WorkflowEngine from "../../workflows/WorkflowEngine.ts";
import * as Workflows from "../../workflows/Workflows.ts";
import {
  guardGoalStarts,
  makeWorkbenchGoalExecutor,
} from "../../workflows/workbenchGoalExecutor.ts";
import * as Files from "../files/bootstrap.ts";
import * as FileRoutes from "../files/http.ts";
import * as GoalProject from "../goalProjectLocation.ts";
import * as GoalRoutes from "../goals.ts";
import * as WorkbenchBootstrap from "../bootstrap.ts";
import * as ReviewRoutes from "../reviewRoutes.ts";

class AuthApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.auth) {}
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodePlan = Schema.decodeEffect(WorkbenchGoalPlan);
const decodeRun = Schema.decodeEffect(OrchestrationV2Run);
const decodeJson = Schema.decodeUnknownEffect(Schema.Json);
export async function createRootGoalUploadHarness(
  reviewMeter = false,
  reviewable = false,
  parkLeaf = false,
) {
  const project = {
    id: "upload-project",
    teamId: "upload-team",
    name: "材料项目",
    workDirectory: null,
  };
  const received: Array<{ stage: string; bytes: string[]; threadId: string }> = [];
  let planCalls = 0;
  const runs = new Map<string, OrchestrationV2Run>();
  const taskIds = new Set<string>();
  let goals: Goals.WorkbenchGoals["Service"] | undefined;
  const credential = "root-goal-upload-test-credential";
  const config = Layer.effect(
    ServerConfig.ServerConfig,
    Effect.gen(function* () {
      const current = yield* ServerConfig.ServerConfig;
      return {
        ...current,
        devUrl: new URL("http://127.0.0.1:5173"),
        devAuthToken: Redacted.make(credential),
      };
    }),
  ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "root-goal-upload-" })));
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
  const organization = {
    rootNodeId: "root",
    nodes: [
      role("root", []),
      ...(reviewMeter
        ? [
            {
              ...role("leaf", ["root"]),
              reviewRules: [
                { id: "meter", taskType: "meter-review", reviewerNodeId: "human", required: true },
              ],
            },
            { ...role("human", ["root"]), assignee: { kind: "person", personId: "reviewer" } },
          ]
        : [role("leaf", ["root"])]),
    ],
  };
  // Rewrites the reviewer seat to the identity the signed-in session actually has, so the
  // browser can decide the reviews it opens. A fixture only; production auth is untouched.
  let updateReviewerSeat: ((reviewerId: string) => Effect.Effect<void>) | undefined;
  let insertReviewProbe: (() => Effect.Effect<void>) | undefined;
  const fixtures = Layer.effectDiscard(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // A bare review task row, so the reviewer's own identity can be read back without a
      // full goal run. It carries no steps and is never decided.
      insertReviewProbe = () =>
        sql`INSERT INTO workbench_review_tasks VALUES ('reviewer-identity-probe', ${JSON.stringify({ taskId: "reviewer-identity-probe", steps: [] })}, 0) ON CONFLICT(task_id) DO NOTHING`.pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.asVoid,
          Effect.orDie,
        );
      yield* sql`INSERT INTO workbench_teams VALUES (${project.teamId},'upload-team-request','Team','','','','admin','admin')`;
      yield* sql`INSERT INTO workbench_projects VALUES (${project.id},'upload-project-request',${project.teamId},${project.name},NULL,'','','admin','admin')`;
      yield* sql`CREATE TABLE workbench_organization_revisions (team_id TEXT, revision INTEGER, snapshot TEXT)`;
      yield* sql`INSERT INTO workbench_organization_revisions VALUES (${project.teamId},1,${encodeJson({ organization })})`;
      updateReviewerSeat = (reviewerId) => {
        const next = structuredClone(organization);
        for (const node of next.nodes)
          if (node.id === "human") node.assignee = { kind: "person", personId: reviewerId };
        return sql`UPDATE workbench_organization_revisions SET snapshot = ${encodeJson({ organization: next })} WHERE team_id = ${project.teamId}`.pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.asVoid,
          Effect.orDie,
        );
      };
    }),
  ).pipe(Layer.provide(SqliteWorkbenchStore.layer));
  const providers = Layer.mock(ProviderRegistry)({
    getProviders: Effect.succeed([
      {
        instanceId: "instance-1",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        status: "ready",
        availability: "available",
        driver: "codex",
        models: [
          { slug: "model-1", name: "Test", isDefault: true, isCustom: false, capabilities: null },
        ],
      } as never,
    ]),
  });
  const projects = Layer.mock(ProjectService)({
    getById: () => Effect.succeedSome({} as never),
    bootstrap: (input) => Effect.succeed({ project: { id: input.projectId } } as never),
  });
  const threadBoundary = Layer.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { attachmentsDir } = yield* ServerConfig.ServerConfig;
      const accept = Effect.fn("RootGoalUploadHarness.accept")(function* (
        threadId: ThreadId,
        messageId: MessageId | undefined,
        stage: string,
        attachments: readonly ChatAttachment[],
        outputSchema: Readonly<Record<string, Schema.Json>> | undefined,
      ) {
        if (!messageId) throw new Error("Agent turn has no message ID");
        const bytes = yield* Effect.forEach(attachments, (attachment) => {
          const path = resolveAttachmentPathById({ attachmentsDir, attachmentId: attachment.id });
          if (!path) throw new Error("Agent attachment has no stored bytes");
          return fs.readFileString(path);
        });
        received.push({ stage, bytes, threadId });
        const output =
          stage === "plan" && parkLeaf && ++planCalls > 1
            ? yield* decodePlan({
                message: "Audit the leaf",
                needsInput: false,
                steps: [
                  {
                    id: "leaf",
                    nodeId: "leaf",
                    input: "Audit the leaf output",
                    dependsOn: [],
                    expectedOutput: "Audit result",
                    taskType: "audit",
                  },
                ],
              })
            : stage === "plan"
              ? yield* decodePlan({
                  message: "Delegate research",
                  needsInput: false,
                  steps: [
                    {
                      id: "leaf",
                      nodeId: "leaf",
                      input: "Research",
                      dependsOn: [],
                      expectedOutput: "Evidence",
                      taskType: reviewMeter ? "meter-review" : "research",
                      ...(reviewMeter && { reviewRuleIds: ["meter"] }),
                    },
                  ],
                })
              : stage === "replan"
                ? yield* decodePlan({
                    message: "Audit the leaf",
                    needsInput: false,
                    steps: [
                      {
                        id: "leaf",
                        nodeId: "leaf",
                        input: "Audit the leaf output",
                        dependsOn: [],
                        expectedOutput: "Audit result",
                        taskType: "audit",
                      },
                    ],
                  })
                : stage === "leaf" && parkLeaf
                  ? { needsInput: true, text: "预算多少？" }
                  : stage === "leaf"
                    ? {
                        version: 2,
                        needsInput: false,
                        blocks: [
                          { id: "reading", markdown: "Verified leaf evidence" },
                          {
                            id: "meter",
                            markdown: reviewMeter
                              ? `The meter was overdue for calibration.\n\n${"A calibration entry was recorded. ".repeat(70)}End of log.`
                              : "The meter was overdue for calibration.",
                          },
                        ],
                        handoff: {
                          conclusions: ["Review the reading"],
                          measurements: [],
                          unresolved: [],
                          evidence: [
                            { kind: "paragraph", blockId: "reading", stance: "supports" },
                            { kind: "paragraph", blockId: "meter", stance: "opposes" },
                          ],
                        },
                      }
                    : stage === "message"
                      ? "Clarification received"
                      : "Verified team conclusion";
        const now = DateTime.makeUnsafe("2026-11-29T00:00:00.000Z");
        const run = yield* decodeRun({
          id: messageId,
          threadId,
          ordinal: runs.size + 1,
          providerInstanceId: "instance-1",
          modelSelection: { instanceId: "instance-1", model: "model-1" },
          providerThreadId: null,
          userMessageId: messageId,
          rootNodeId: null,
          activeAttemptId: null,
          status: "completed",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
          checkpointId: null,
          contextHandoffId: null,
          ...(outputSchema === undefined ? {} : { outputSchema }),
          output: {
            value: yield* decodeJson(output),
            submittedAt: "2026-11-29T00:00:00.000Z",
          },
        });
        runs.set(run.id, run);
        return run;
      }, Effect.orDie);
      return Layer.mergeAll(
        Layer.mock(ThreadLaunchService)({
          launch: Effect.fn("RootGoalUploadHarness.launch")(function* (input) {
            if (!input.threadId || !input.initialMessage || !input.workflowRun)
              throw new Error("Missing workflow launch metadata");
            const message = input.initialMessage;
            const run = yield* accept(
              input.threadId,
              message.messageId,
              input.workflowRun.step,
              message.attachments,
              message.outputSchema,
            );
            return { threadId: input.threadId, projection: { runs: [run] } } as never;
          }),
        }),
        Layer.mock(ThreadManagementService)({
          getThreadShell: () =>
            Effect.succeed({
              projectId: ProjectId.make("native-upload-project"),
              modelSelection: { instanceId: "instance-1", model: "model-1" },
              deletedAt: null,
            } as never),
          sendToThread: (input) =>
            accept(
              input.threadId,
              input.messageId,
              input.text.startsWith("Act as the team's root planner") ||
                input.text.includes("Use these exact Agent role IDs")
                ? "plan"
                : input.text.startsWith("Write the team's formal conclusion")
                  ? "synthesis"
                  : "message",
              input.attachments,
              input.outputSchema,
            ).pipe(Effect.map((run) => ({ run }) as never)),
          waitForThread: (input) =>
            Effect.sync(() => {
              const run = input.runId === undefined ? undefined : runs.get(input.runId);
              if (!run) throw new Error("Unknown external agent turn");
              return { threadId: input.threadId, run, timedOut: false };
            }),
          getThreadRecords: () =>
            Effect.succeed({ messages: [], turnItems: [], providerTurns: [] } as never),
        }),
      );
    }),
  );
  const agents = WorkflowAgentThreads.layer.pipe(
    Layer.provide(Files.layerService),
    Layer.provide(threadBoundary),
    Layer.provide(projects),
    Layer.provide(providers),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ThreadIssueService)({}),
        Layer.mock(PeerLinks)({}),
        Layer.mock(PeerMcpClient)({}),
        Layer.mock(ServerSettingsService)({
          getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
        }),
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getEnvironmentId: Effect.succeed(EnvironmentId.make("upload-local")),
        }),
        Layer.succeed(WorkflowForge, unavailable),
      ),
    ),
  );
  const executionLayer = GoalExecution.layer.pipe(
    Layer.provide(AgentDeltas.layerConfig),
    Layer.provide(
      Layer.mock(ServerSettingsService)({
        getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
        withSettingsSnapshot: (use) => use(DEFAULT_SERVER_SETTINGS),
      }),
    ),
    Layer.provide(Files.layerService),
    Layer.provide(GoalStore.layerDatabase),
    Layer.provide(agents),
    Layer.provide(providers),
    Layer.provide(GoalProject.layer.pipe(Layer.provide(projects))),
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
    Layer.provide(Layer.succeed(WorkflowForge, unavailable)),
  );
  const goalLayer = Goals.layer.pipe(Layer.provideMerge(runtime));
  const auth = EnvironmentAuth.layer.pipe(
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(ServerEnvironment.layerIdentity),
  );
  const routes = Layer.mergeAll(
    WorkbenchBootstrap.layer,
    Layer.unwrap(
      Effect.map(Goals.WorkbenchGoals, (service) => {
        goals = service;
        return GoalRoutes.layer.pipe(
          HttpRouter.provideRequest(Layer.succeed(Goals.WorkbenchGoals, service)),
        );
      }),
    ).pipe(Layer.provide(goalLayer)),
    ReviewRoutes.layer.pipe(Layer.provide(goalLayer)),
    FileRoutes.layer.pipe(Layer.provide(Files.layerService)),
    HttpApiBuilder.layer(AuthApi).pipe(
      Layer.provide(AuthHttp.layer),
      Layer.provide(AuthHttp.layerAuthenticatedAuth),
    ),
  ).pipe(
    Layer.provideMerge(auth),
    HttpRouter.provideRequest(ServerSecretStore.layer),
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provide(fixtures),
    Layer.provideMerge(SqlitePersistence.layerConfig),
    Layer.provide(config),
    Layer.provide(HttpPlatform.layer.pipe(Layer.provideMerge(Etag.layerWeak))),
    HttpRouter.provideRequest(NodeCrypto.layer),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const server = HttpRouter.toWebHandler(routes, { disableLogger: true });
  const handler = async (request: Request) => {
    const response = await server.handler(request);
    if (
      request.method === "POST" &&
      response.ok &&
      /\/goals(?:\/[^/]+\/(?:messages|preview|start|task-changes|task-changes\/confirm))?$/.test(
        new URL(request.url).pathname,
      )
    ) {
      const { taskId } = (await response.clone().json()) as { taskId: string };
      taskIds.add(taskId);
      if (!goals) throw new Error("Goal service is not initialized");
      await Effect.runPromise(goals.awaitIdle(taskId));
    }
    return response;
  };
  try {
    const response = await handler(
      new Request("http://localhost/api/auth/browser-session", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ credential }),
      }),
    );
    const cookie = response.headers.getSetCookie()[0]?.split(";", 1)[0];
    if (response.status !== 200 || !cookie)
      throw new Error(`Harness sign-in failed: ${response.status}`);
    if (reviewable) {
      // The reviewer seat must name the identity this session actually authenticates as.
      if (!updateReviewerSeat || !insertReviewProbe)
        throw new Error("The review fixture is not initialized.");
      await Effect.runPromise(insertReviewProbe());
      const snapshot = await handler(
        new Request("http://localhost/api/workbench/tasks/reviewer-identity-probe/review", {
          headers: { cookie },
        }),
      );
      const { currentUserId } = (await snapshot.json()) as { currentUserId?: string };
      if (typeof currentUserId !== "string")
        throw new Error("Review identity probe found no reviewer seat.");
      await Effect.runPromise(updateReviewerSeat(currentUserId));
    }
    return {
      project,
      cookie,
      handler,
      readAgentBytes: async () => {
        if (!goals) throw new Error("Goal service is not initialized");
        for (const taskId of taskIds) await Effect.runPromise(goals.awaitIdle(taskId));
        return received.map((entry) => ({ ...entry, bytes: [...entry.bytes] }));
      },
      dispose: server.dispose,
    };
  } catch (error) {
    await server.dispose();
    throw error;
  }
}
