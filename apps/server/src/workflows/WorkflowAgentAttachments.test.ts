import * as NodeSqlite from "node:sqlite";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  MANUAL_ROOT_CONVERSATION_ORIGIN,
  ProviderDriverKind,
  WORKBENCH_EXECUTOR_NAME,
  ServerProvider,
  type ChatAttachment,
} from "@t3tools/contracts";
import { ProjectRepository } from "@t3tools/workbench-core";
import { SqliteWorkbenchStore } from "@t3tools/workbench-adapters";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import { resolveAttachmentPathById } from "../attachmentStore.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { ProviderMcpEnabled } from "../orchestration-v2/ProviderSessionManager.ts";
import { ThreadIssueService } from "../orchestration-v2/ThreadIssueService.ts";
import { ThreadLaunchService } from "../orchestration-v2/ThreadLaunchService.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { PeerLinks } from "../peer/PeerLinks.ts";
import { PeerMcpClient } from "../peer/PeerMcpClient.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import WorkflowsMigration from "../persistence/Migrations/110_Workflows.ts";
import * as DispatchStore from "../workbench/WorkbenchDispatchStore.ts";
import { openGoalStore } from "@t3tools/workbench-adapters/sqlite-goals";
import { GoalDatabase, makeGoalDatabase } from "../workbench/workbenchGoalLayers.ts";
import * as Files from "../workbench/files/WorkbenchFiles.ts";
import { layerTasks } from "../workbench/files/bootstrap.ts";
import { layerKeyValues } from "./stepServices.ts";
import { WorkflowAgents } from "./WorkflowAgents.ts";
import * as WorkflowAgentThreads from "./WorkflowAgentThreads.ts";
import * as WorkflowStore from "./WorkflowStore.ts";

it.effect.each([
  {
    driver: "codex",
    status: "completed",
    turnTokenUsage: { usageStatus: "complete", inputTokens: 13, outputTokens: 5 },
    usage: { kind: "reported", inputTokens: 13, outputTokens: 5 },
  },
  {
    driver: "claudeAgent",
    status: "failed",
    turnTokenUsage: undefined,
    usage: { kind: "unknown" },
  },
  {
    driver: "pi",
    status: "completed",
    tokenUsage: { usedTokens: 7_000, inputTokens: 31, outputTokens: 11 },
    usage: { kind: "partial", inputTokens: 31, outputTokens: 11 },
  },
  {
    driver: "claudeAgent",
    status: "completed",
    standaloneReply:
      'I found the answer.\n```json\n{"finding":"requested output"}\n```\nEnd of answer.',
    expectedOutput: { finding: "requested output" },
    usage: { kind: "unknown" },
  },
  {
    driver: "pi",
    status: "completed",
    standaloneReply: "The final conclusion",
    expectedOutput: "The final conclusion",
    usage: { kind: "unknown" },
  },
  {
    driver: "pi",
    status: "completed",
    standaloneReply: null,
    expectedOutput: undefined,
    usage: { kind: "unknown" },
  },
] as const)("returns the requested $driver turn's output, failure and available usage", (fixture) =>
  Effect.gen(function* () {
    const run = {
      id: "requested-turn",
      rootNodeId: "root",
      activeAttemptId: "current-attempt",
      status: fixture.status,
      ...(fixture.status === "completed" &&
        !("standaloneReply" in fixture) && {
          output: { value: { finding: "requested output" } },
        }),
      ...("standaloneReply" in fixture && {
        outputSchema:
          typeof fixture.expectedOutput === "string" || fixture.expectedOutput === undefined
            ? { type: "string", minLength: 1 }
            : {
                type: "object",
                properties: { finding: { type: "string" } },
                required: ["finding"],
                additionalProperties: false,
              },
      }),
    };
    const threads = WorkflowAgentThreads.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ThreadManagementService)({
            getThreadShell: () =>
              Effect.succeed({
                projectId: "runtime-project",
                workflowRun: { workflow: WORKBENCH_EXECUTOR_NAME },
              } as never),
            waitForThread: () => Effect.succeed({ timedOut: false, run } as never),
            getThreadRecords: () =>
              Effect.succeed({
                messages: [],
                turnItems:
                  fixture.status === "failed"
                    ? [
                        {
                          runId: run.id,
                          type: "error",
                          failure: { class: "validation_error", message: "Input too large" },
                        },
                      ]
                    : "standaloneReply" in fixture
                      ? [
                          {
                            runId: run.id,
                            type: "assistant_message",
                            text: "Old attempt",
                            providerTurnId: "old-turn",
                            status: "completed",
                            ordinal: 9,
                          },
                          ...(fixture.standaloneReply === null
                            ? []
                            : [
                                {
                                  runId: run.id,
                                  type: "assistant_message",
                                  text: fixture.standaloneReply,
                                  providerTurnId: "active-turn",
                                  status: "completed",
                                  ordinal: 7,
                                },
                              ]),
                        ]
                      : [],
                providerTurns: [
                  {
                    id: "old-turn",
                    nodeId: "root",
                    runAttemptId: "old-attempt",
                    turnTokenUsage: {
                      usageStatus: "complete",
                      inputTokens: 999,
                      outputTokens: 999,
                    },
                  },
                  {
                    id: "active-turn",
                    ordinal: 2,
                    nodeId: "root",
                    runAttemptId: run.activeAttemptId,
                    ...fixture,
                  },
                  {
                    nodeId: "child",
                    runAttemptId: run.activeAttemptId,
                    turnTokenUsage: {
                      usageStatus: "complete",
                      inputTokens: 777,
                      outputTokens: 777,
                    },
                  },
                ],
              } as never),
          }),
          Layer.mock(ThreadLaunchService)({}),
          Layer.mock(ThreadIssueService)({}),
          Layer.mock(ProjectService)({}),
          Layer.mock(ProviderRegistry)({
            getProviders: Effect.succeed([
              { ...provider, driver: ProviderDriverKind.make(fixture.driver) },
            ]),
          }),
          Layer.mock(ServerSettingsService)({}),
          Layer.mock(ServerEnvironment)({
            getEnvironmentId: Effect.succeed(EnvironmentId.make("local")),
          }),
          Layer.mock(PeerLinks)({}),
          Layer.mock(PeerMcpClient)({}),
          Layer.succeed(WorkflowForge, unavailable),
          Layer.succeed(ProviderMcpEnabled, !("standaloneReply" in fixture)),
          NodeCrypto.layer,
        ),
      ),
    );
    const result = yield* Effect.flatMap(WorkflowAgents, (agents) =>
      agents.result({ threadId: "thread", turnId: run.id }),
    ).pipe(Effect.provide(threads));
    assert.deepEqual(result.usage, fixture.usage);
    if (fixture.status === "completed") {
      assert.equal(result.ending, "completed");
      if ("standaloneReply" in fixture && fixture.standaloneReply === null)
        assert.equal(result.reply, "");
      assert.deepEqual(
        result.output,
        "expectedOutput" in fixture ? fixture.expectedOutput : { finding: "requested output" },
      );
    } else {
      assert.equal(result.ending, "failed");
      assert.equal(result.detail, "Input too large");
    }
  }),
);
import { unavailable, WorkflowForge } from "./WorkflowForge.ts";

const provider = Schema.decodeSync(ServerProvider)({
  instanceId: "provider",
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
      slug: "test",
      name: "Fixture",
      isCustom: false,
      isDefault: true,
      capabilities: null,
    },
  ],
});

it.effect(
  "dispatch and root turns receive pinned attachments and the manual root cannot continue a step thread",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "wb-thread-files-" });
      const fileLayer = Files.layerAt({ storageRoot: root }).pipe(
        Layer.provide(
          Layer.mock(ProjectRepository.ProjectRepository)({
            findById: () => Effect.succeed({ id: "project" } as never),
          }),
        ),
        Layer.provide(
          Layer.succeed(Files.WorkbenchFileTasks, {
            get: (taskId) =>
              Effect.succeed({
                projectId: "project",
                taskId,
                attemptId: "attempt",
                ownerId: "owner",
                status: "launched" as const,
              }),
            recover: () => Effect.undefined,
            complete: () => Effect.void,
          }),
        ),
      );
      yield* Effect.gen(function* () {
        const files = yield* Files.WorkbenchFiles;
        const actor = { kind: "workbench-admin", userId: "owner" } as const;
        const material = yield* files.stage({
          scope: { kind: "project", projectId: "project" },
          actor,
          file: {
            name: "notes.txt",
            mimeType: "text/plain",
            bytes: new TextEncoder().encode("provider receives these bytes"),
          },
        });
        for (const taskId of ["dispatch-task", "goal-task", "manual-root-task"])
          yield* files.capture({
            projectId: "project",
            taskId,
            actor,
            materialIds: [material.materialId],
          });
        yield* files.remove({ projectId: "project", actor, materialId: material.materialId });
        const received: (readonly ChatAttachment[])[] = [];
        const origins = new Map<
          string,
          NonNullable<Parameters<ThreadLaunchService["Service"]["launch"]>[0]["workflowRun"]>
        >();
        const threads = WorkflowAgentThreads.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(Files.WorkbenchFiles, files),
              Layer.mock(ProviderRegistry)({ getProviders: Effect.succeed([provider]) }),
              Layer.mock(ServerEnvironment)({
                getEnvironmentId: Effect.succeed(EnvironmentId.make("local")),
              }),
              Layer.mock(ThreadManagementService)({
                getThreadShell: (threadId) =>
                  Effect.sync(
                    () =>
                      ({
                        projectId: "runtime-project",
                        deletedAt: null,
                        workflowRun: origins.get(threadId),
                        modelSelection: { instanceId: "provider", model: "test" },
                      }) as never,
                  ),
                sendToThread: (request) =>
                  Effect.sync(() => {
                    received.push(request.attachments ?? []);
                    return { run: { id: "goal-turn" } } as never;
                  }),
              }),
              Layer.mock(ThreadLaunchService)({
                launch: (request) =>
                  Effect.sync(() => {
                    if (!request.initialMessage || !request.threadId || !request.workflowRun)
                      throw new Error("Expected a scoped initial message");
                    origins.set(request.threadId, request.workflowRun);
                    received.push(request.initialMessage.attachments ?? []);
                    return {
                      threadId: request.threadId,
                      projection: {
                        runs: [
                          { id: "dispatch-turn", userMessageId: request.initialMessage.messageId },
                        ],
                      },
                    } as never;
                  }),
              }),
              Layer.mock(ThreadIssueService)({}),
              Layer.mock(ProjectService)({
                getById: () => Effect.succeedSome({} as never),
              }),
              Layer.mock(ServerSettingsService)({
                getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
              }),
              Layer.mock(PeerLinks)({}),
              Layer.mock(PeerMcpClient)({}),
              Layer.succeed(WorkflowForge, unavailable),
              NodeCrypto.layer,
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const agents = yield* WorkflowAgents;
          let dispatchThread: string | undefined;
          for (const taskId of ["dispatch-task", "goal-task", "manual-root-task"]) {
            const workflow =
              taskId === "manual-root-task"
                ? MANUAL_ROOT_CONVERSATION_ORIGIN
                : taskId === "dispatch-task"
                  ? WORKBENCH_EXECUTOR_NAME
                  : "workbench";
            const input = {
              key: taskId,
              origin: {
                runId: taskId,
                workflow,
                step: taskId === "manual-root-task" ? "root" : "execute",
              },
              title: taskId,
              prompt: "Read the attachment",
              outputSchema: undefined,
              model: { instanceId: "provider", model: "test" },
              project: "runtime-project",
              thread: taskId === "goal-task" ? "existing-thread" : undefined,
              environment: undefined,
              materials: {
                projectId: "project",
                taskId,
                ownerId: "owner",
                materialIds: [material.materialId],
              },
            };
            if (input.thread !== undefined) {
              const mismatch = yield* agents
                .start({ ...input, model: { instanceId: "provider", model: "replacement" } })
                .pipe(Effect.flip);
              assert.include(mismatch.reason, "different provider or model");
            }
            const turn = yield* agents.start(input);
            if (taskId === "dispatch-task") dispatchThread = turn.threadId;
            if (taskId === "manual-root-task") {
              assert.notEqual(turn.threadId, dispatchThread);
              const followup = { ...input, key: `${taskId}/followup`, thread: turn.threadId };
              const refusal = yield* agents
                .start({ ...followup, thread: dispatchThread })
                .pipe(Effect.flip);
              assert.include(refusal.reason, "Internal workbench threads");
              const continued = yield* agents.start(followup);
              assert.equal(continued.threadId, turn.threadId);
            }
            const remote = yield* agents
              .start({ ...input, environment: "remote" })
              .pipe(Effect.flip);
            assert.include(remote.reason, "staged in the target environment");
          }
        }).pipe(Effect.provide(threads));
        assert.lengthOf(received, 4);
        for (const attachments of received) {
          assert.lengthOf(attachments, 1);
          const attachmentPath = resolveAttachmentPathById({
            attachmentsDir: `${root}/attachments`,
            attachmentId: attachments[0]!.id,
          });
          assert.equal(yield* fs.readFileString(attachmentPath!), "provider receives these bytes");
        }
      }).pipe(Effect.provide(fileLayer));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "root goal, leaf and clarification turns receive immutable pinned bytes after reopening file storage",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "wb-goal-thread-files-" });
      const filename = `${root}/state.sqlite`;
      const database = NodeSqliteClient.layer({ filename });
      yield* WorkflowsMigration.pipe(Effect.provide(database));
      const goalDatabase = yield* Effect.acquireRelease(
        Effect.sync(() => new NodeSqlite.DatabaseSync(filename)),
        (connection) => Effect.sync(() => connection.close()),
      );
      const infrastructure = Layer.mergeAll(
        WorkflowStore.layer,
        SqliteWorkbenchStore.layer,
        DispatchStore.layer.pipe(Layer.provide(layerKeyValues)),
        Layer.effect(GoalDatabase, makeGoalDatabase(goalDatabase)),
      ).pipe(Layer.provide(database), Layer.provide(NodeCrypto.layer));
      yield* Effect.gen(function* () {
        const projects = yield* ProjectRepository.ProjectRepository;
        yield* projects.insert(
          {
            id: "goal-project",
            teamId: null,
            name: "Hiring",
            workDirectory: null,
            createdAt: "2026-11-29T00:00:00.000Z",
            updatedAt: "2026-11-29T00:00:00.000Z",
            createdBy: "owner",
            updatedBy: "owner",
          },
          "goal-project-request",
        );
        const goal = openGoalStore(goalDatabase).create(
          "goal-project",
          "owner",
          {
            goal: "Review applicants",
            requestId: "root-goal-request",
          },
          () => undefined,
        );
        const fileLayer = Files.layerAt({ storageRoot: `${root}/files` }).pipe(
          Layer.provide(layerTasks),
        );
        const actor = { kind: "workbench-admin", userId: "owner" } as const;
        const received: Array<{
          readonly kind: "launch" | "continue";
          readonly threadId: string;
          readonly text: string;
          readonly attachments: readonly ChatAttachment[];
        }> = [];
        const threadLayer = WorkflowAgentThreads.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderRegistry)({ getProviders: Effect.succeed([provider]) }),
              Layer.mock(ServerEnvironment)({
                getEnvironmentId: Effect.succeed(EnvironmentId.make("local")),
              }),
              Layer.mock(ThreadManagementService)({
                getThreadShell: () =>
                  Effect.succeed({ projectId: "runtime-project", deletedAt: null } as never),
                sendToThread: (request) =>
                  Effect.sync(() => {
                    received.push({ kind: "continue", ...request });
                    return { run: { id: request.messageId } } as never;
                  }),
              }),
              Layer.mock(ThreadLaunchService)({
                launch: (request) =>
                  Effect.sync(() => {
                    assert(request.threadId !== undefined);
                    assert(request.initialMessage !== undefined);
                    received.push({
                      kind: "launch",
                      threadId: request.threadId,
                      ...request.initialMessage,
                    });
                    return {
                      threadId: request.threadId,
                      projection: {
                        runs: [
                          {
                            id: request.initialMessage.messageId,
                            userMessageId: request.initialMessage.messageId,
                          },
                        ],
                      },
                    } as never;
                  }),
              }),
              Layer.mock(ThreadIssueService)({}),
              Layer.mock(ProjectService)({
                getById: () => Effect.succeedSome({} as never),
              }),
              Layer.mock(ServerSettingsService)({
                getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
              }),
              Layer.mock(PeerLinks)({}),
              Layer.mock(PeerMcpClient)({}),
              Layer.succeed(WorkflowForge, unavailable),
              NodeCrypto.layer,
            ),
          ),
        );
        const start = (step: string, materialIds: readonly string[], thread?: string) =>
          Effect.flatMap(WorkflowAgents, (agents) =>
            agents.start({
              key: `workbench-goal/${goal.taskId}/${step}/0`,
              origin: { runId: goal.taskId, workflow: "workbench-goal", step },
              title: step,
              prompt: step,
              outputSchema: undefined,
              model: thread === undefined ? { instanceId: "provider", model: "test" } : undefined,
              project: thread === undefined ? "runtime-project" : undefined,
              thread,
              environment: undefined,
              materials: {
                projectId: goal.projectId,
                taskId: goal.taskId,
                ownerId: goal.actor,
                materialIds,
              },
            }),
          );
        const initial = yield* Effect.gen(function* () {
          const files = yield* Files.WorkbenchFiles;
          const material = yield* files.stage({
            scope: { kind: "project", projectId: goal.projectId },
            actor,
            file: {
              name: "applicants.txt",
              mimeType: "text/plain",
              bytes: new TextEncoder().encode("Original applicant evidence"),
            },
          });
          yield* files.capture({
            projectId: goal.projectId,
            taskId: goal.taskId,
            actor,
            materialIds: [material.materialId],
          });
          yield* files.remove({
            projectId: goal.projectId,
            actor,
            materialId: material.materialId,
          });
          const turns = yield* Effect.gen(function* () {
            const rootTurn = yield* start("plan", [material.materialId]);
            const leafTurn = yield* start("research", [material.materialId]);
            assert.notEqual(rootTurn.threadId, leafTurn.threadId);
            return rootTurn;
          }).pipe(Effect.provide(threadLayer));
          return { materialId: material.materialId, rootThread: turns.threadId };
        }).pipe(Effect.provide(fileLayer), Effect.scoped);
        yield* Effect.gen(function* () {
          const files = yield* Files.WorkbenchFiles;
          assert.deepEqual(yield* files.list({ projectId: goal.projectId, actor }), []);
          yield* start("synthesize", [initial.materialId], initial.rootThread);
          const clarification = yield* files.stage({
            scope: { kind: "project", projectId: goal.projectId },
            actor,
            file: {
              name: "applicants.txt",
              mimeType: "text/plain",
              bytes: new TextEncoder().encode("Clarification: only interview finalists"),
            },
          });
          const materialIds = [initial.materialId, clarification.materialId];
          yield* files.capture({
            projectId: goal.projectId,
            taskId: goal.taskId,
            actor,
            materialIds,
          });
          yield* files.remove({
            projectId: goal.projectId,
            actor,
            materialId: clarification.materialId,
          });
          yield* start("clarification", materialIds, initial.rootThread);
          yield* start("research-after-clarification", materialIds);
        }).pipe(Effect.provide(threadLayer.pipe(Layer.provideMerge(fileLayer))), Effect.scoped);
        assert.deepEqual(
          received.map(({ kind, text }) => [kind, text]),
          [
            ["launch", "plan"],
            ["launch", "research"],
            ["continue", "synthesize"],
            ["continue", "clarification"],
            ["launch", "research-after-clarification"],
          ],
        );
        assert.equal(received[2]!.threadId, initial.rootThread);
        assert.equal(received[3]!.threadId, initial.rootThread);
        assert.equal(received[2]!.attachments[0]!.id, received[0]!.attachments[0]!.id);
        assert.notEqual(received[1]!.attachments[0]!.id, received[0]!.attachments[0]!.id);
        for (const [index, request] of received.entries()) {
          const expected =
            index < 3
              ? ["Original applicant evidence"]
              : ["Original applicant evidence", "Clarification: only interview finalists"];
          assert.lengthOf(request.attachments, expected.length);
          for (const [attachmentIndex, attachment] of request.attachments.entries()) {
            assert.equal(attachment.type, "file");
            assert.equal(attachment.name, "applicants.txt");
            const attachmentPath = resolveAttachmentPathById({
              attachmentsDir: `${root}/files/attachments`,
              attachmentId: attachment.id,
            });
            assert.isNotNull(attachmentPath);
            assert.equal(yield* fs.readFileString(attachmentPath!), expected[attachmentIndex]);
          }
        }
      }).pipe(Effect.provide(infrastructure));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);
