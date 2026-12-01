import { expect, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2TurnItem,
  OrchestratorMcpThreadReadResult,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as TaskDetailThreads from "./TaskDetailThreads.ts";
import { AgentTrail } from "./AgentTrailService.ts";

const threadId = ThreadId.make("thread-draft");
const projectId = ProjectId.make("project-a");
const at = DateTime.makeUnsafe("2026-11-29T00:00:00Z");
const target = { projectId, threadId, environmentId: null };
const decodeTurnItem = Schema.decodeEffect(OrchestrationV2TurnItem);
const decodeRun = Schema.decodeEffect(OrchestrationV2Run);
const decodeProviderTurn = Schema.decodeEffect(OrchestrationV2ProviderTurn);
const decodeProviderThread = Schema.decodeEffect(OrchestrationV2ProviderThread);
const decodeRunAttempt = Schema.decodeEffect(OrchestrationV2RunAttempt);
const decodeRuntimeRequest = Schema.decodeEffect(OrchestrationV2RuntimeRequest);
const decodeLocalItem = Schema.decodeSync(OrchestrationV2ProjectedTurnItem);
const decodeRemotePage = Schema.decodeSync(OrchestratorMcpThreadReadResult);

it.effect(
  "links only native turns belonging to the pinned local attempt without returning native IDs",
  () =>
    Effect.gen(function* () {
      const shell = { ...liveThreadShell(threadId), projectId };
      const run = yield* decodeRun({
        id: "run-one",
        threadId,
        ordinal: 1,
        providerInstanceId: "pi",
        modelSelection: { instanceId: "pi", model: "test" },
        providerThreadId: "provider-thread",
        userMessageId: "message",
        rootNodeId: null,
        activeAttemptId: null,
        status: "completed",
        requestedAt: at,
        startedAt: at,
        completedAt: at,
        checkpointId: null,
        contextHandoffId: null,
      });
      const nativeTurn = yield* decodeProviderTurn({
        id: "turn-one",
        providerThreadId: "provider-thread",
        nodeId: NodeId.make("node"),
        runAttemptId: "attempt-one",
        nativeTurnRef: { driver: "pi", nativeId: "private-native-id", strength: "strong" },
        nativeThreadRef: { driver: "pi", nativeId: "/fixture/session.jsonl", strength: "strong" },
        piSessionMatchKey: "fixture-match-key",
        ordinal: 1,
        status: "completed",
        startedAt: at,
        completedAt: at,
      });
      const providerThread = yield* decodeProviderThread({
        id: "provider-thread",
        driver: "pi",
        providerInstanceId: "pi",
        providerSessionId: null,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: at,
        updatedAt: at,
      });
      const attempt = yield* decodeRunAttempt({
        id: "attempt-one",
        runId: "run-one",
        attemptOrdinal: 1,
        rootNodeId: "node",
        providerInstanceId: "pi",
        providerThreadId: "provider-thread",
        providerTurnId: null,
        reason: "initial",
        status: "completed",
        startedAt: at,
        completedAt: at,
      });
      const item = yield* decodeTurnItem({
        id: "provider-item/private-call-id",
        threadId,
        runId: run.id,
        nodeId: null,
        providerThreadId: providerThread.id,
        providerTurnId: nativeTurn.id,
        nativeItemRef: { driver: "pi", nativeId: "private-call-id", strength: "strong" },
        parentItemId: null,
        ordinal: 1,
        status: "completed",
        title: null,
        startedAt: at,
        completedAt: at,
        updatedAt: at,
        type: "command_execution",
        input: "private-command",
      });
      const request = yield* decodeRuntimeRequest({
        id: "private-request-id",
        nodeId: "node",
        providerTurnId: nativeTurn.id,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "message" },
        createdAt: at,
        resolvedAt: null,
      });
      let reads = 0;
      let duplicate = false;
      let running = false;
      let currentAttempt = true;
      let disconnected = false;
      let requestKind: typeof request.kind | undefined;
      const dependencies = Layer.mergeAll(
        Layer.mock(PeerMcpClient.PeerMcpClient)({}),
        Layer.mock(AgentTrail)({
          read: (input) =>
            Effect.sync(() => {
              reads += 1;
              expect(input.projectId).toBe(projectId);
              expect(input.calls.map((call) => call.callId)).toEqual(["private-call-id"]);
              return {
                status: disconnected ? ("not_connected" as const) : ("unlinked" as const),
                activities: [],
              };
            }),
        }),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getProjectThreadRecords: () =>
            Effect.sync(() => ({
              ...idleThreadProjection(shell),
              runs: [
                running
                  ? {
                      ...run,
                      status: "running",
                      activeAttemptId: currentAttempt ? attempt.id : null,
                      completedAt: null,
                    }
                  : run,
              ],
              attempts: [running ? { ...attempt, status: "running", completedAt: null } : attempt],
              providerThreads: [providerThread],
              providerTurns: duplicate
                ? [nativeTurn, { ...nativeTurn, runAttemptId: null }]
                : [running ? { ...nativeTurn, status: "running", completedAt: null } : nativeTurn],
              turnItems: [
                running ? { ...item, status: "running", completedAt: null } : item,
                { ...item, runId: null },
                { ...item, providerTurnId: null },
              ],
              runtimeRequests: requestKind ? [{ ...request, kind: requestKind }] : [],
            })),
          streamDomainEvents: Stream.empty,
        }),
      );
      const read = (turnId: string, environmentId: string | null, notBefore?: string) =>
        Effect.flatMap(TaskDetailThreads.TaskDetailThreads, (threads) =>
          threads.activity!({
            ...target,
            turnId,
            environmentId,
            stepId: "draft",
            ...(notBefore && { notBefore }),
          }),
        ).pipe(Effect.provide(TaskDetailThreads.layer.pipe(Layer.provide(dependencies))));
      const activities = yield* read("run-one", null);
      expect(activities.native).toMatchObject([
        { actor: "Pi", stepId: "draft" },
        { actor: "Pi", stepId: "draft", title: "运行命令", active: false },
      ]);
      expect(JSON.stringify(activities)).not.toMatch(
        /private-native-id|private-call-id|private-command/,
      );
      expect((yield* read("other-run", null)).native).toEqual([]);
      expect((yield* read("run-one", "peer")).native).toEqual([]);
      duplicate = true;
      expect((yield* read("run-one", null)).external.activities).toEqual([]);
      expect(reads).toBe(1);
      duplicate = false;
      running = true;
      disconnected = true;
      expect(yield* read("run-one", null)).toMatchObject({
        waitReason: "tool",
        lastActivityAt: DateTime.formatIso(at),
        external: { status: "not_connected" },
      });
      requestKind = "user_input";
      expect(yield* read("run-one", null)).toMatchObject({ waitReason: "input" });
      requestKind = "command";
      expect(yield* read("run-one", null)).toMatchObject({ waitReason: "approval" });
      currentAttempt = false;
      const stale = yield* read("run-one", null);
      expect(stale.waitReason).toBeUndefined();
      expect(stale.native.at(-1)?.active).toBe(false);
      expect(yield* read("run-one", null, "2026-11-29T00:00:01Z")).toEqual({
        native: [],
        external: { status: "unlinked", activities: [] },
      });
    }),
);

it.effect("reads ordered local pages only from the linked project's live thread", () =>
  Effect.gen(function* () {
    const shell = { ...liveThreadShell(threadId), projectId };
    const positions: number[] = [];
    const dependencies = Layer.mergeAll(
      Layer.mock(PeerMcpClient.PeerMcpClient)({}),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: () => Effect.succeed(shell),
        getTimelinePage: (id, options) =>
          Effect.sync(() => {
            expect(id).toBe(threadId);
            expect(options.limit).toBe(100);
            positions.push(options.afterPosition ?? -1);
            const position = (options.afterPosition ?? -1) + 1;
            const row = decodeLocalItem({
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
                ordinal: position,
                status: "completed",
                title: null,
                startedAt: null,
                completedAt: null,
                updatedAt: at,
                type: "assistant_message",
                messageId: `message-${position}`,
                text: "omitted",
                streaming: false,
              },
            });
            return {
              items: [{ ...row, sourceThreadId: ThreadId.make("hidden-thread") }, row],
              hasMore: position === 0,
              hasEarlier: false,
              totalItems: 2,
            };
          }),
        getProjectThreadRecords: (input, fields, filter) =>
          Effect.sync(() => {
            expect(input).toEqual({ projectId, threadId });
            expect(fields).toEqual(["messages"]);
            expect(filter?.messageIds).toHaveLength(1);
            const messageId = filter?.messageIds?.[0] ?? MessageId.make("missing");
            return {
              ...idleThreadProjection(shell),
              messages: [
                {
                  id: messageId,
                  threadId,
                  runId: null,
                  nodeId: null,
                  role: "assistant" as const,
                  text: messageId === "message-0" ? "a".repeat(4001) : messageId,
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
      }),
    );
    const pages = yield* Effect.flatMap(TaskDetailThreads.TaskDetailThreads, (threads) =>
      Effect.gen(function* () {
        const first = yield* threads.history(target);
        expect(positions).toEqual([-1]);
        expect(first.nextPosition).toBe(0);
        const second = yield* threads.history(target, first.nextPosition!);
        expect(second.nextPosition).toBeNull();
        return [...first.messages, ...second.messages];
      }),
    ).pipe(Effect.provide(TaskDetailThreads.layer.pipe(Layer.provide(dependencies))));
    expect(pages).toMatchObject([
      {
        id: "thread-draft/message-0",
        role: "assistant",
        text: "a".repeat(4000),
        status: "sent",
        textTruncated: true,
      },
      { id: "thread-draft/message-1", role: "assistant", text: "message-1", status: "sent" },
    ]);
    expect(positions).toEqual([-1, 0]);
  }),
);

it.effect(
  "rejects missing, deleted and foreign-project local threads before reading their timeline",
  () =>
    Effect.gen(function* () {
      for (const shell of [
        null,
        { ...liveThreadShell(threadId), projectId: ProjectId.make("project-b") },
        { ...liveThreadShell(threadId), projectId, deletedAt: at },
      ]) {
        const outcome = yield* Effect.flatMap(TaskDetailThreads.TaskDetailThreads, (threads) =>
          Effect.result(threads.history(target)),
        ).pipe(
          Effect.provide(
            TaskDetailThreads.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.mock(PeerMcpClient.PeerMcpClient)({}),
                  Layer.mock(ThreadManagement.ThreadManagementService)({
                    getThreadShell: () => Effect.succeed(shell),
                    streamDomainEvents: Stream.empty,
                  }),
                ),
              ),
            ),
          ),
        );
        expect(outcome).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "TaskDetailThreadError" },
        });
      }
    }),
);

it.effect(
  "reads remote pages without sending, and rejects substituted threads or nonadvancing cursors",
  () =>
    Effect.gen(function* () {
      for (const mode of [
        "pages",
        "foreign",
        "foreign-item",
        "stalled",
        "missing-cursor",
      ] as const) {
        const positions: unknown[] = [];
        const outcome = yield* Effect.flatMap(TaskDetailThreads.TaskDetailThreads, (threads) =>
          Effect.result(
            Effect.gen(function* () {
              const first = yield* threads.history(
                { ...target, environmentId: "remote" },
                mode === "stalled" ? 0 : -1,
              );
              expect(positions).toEqual([-1]);
              if (mode !== "pages") return first;
              const second = yield* threads.history(
                { ...target, environmentId: "remote" },
                first.nextPosition!,
              );
              return [...first.messages, ...second.messages];
            }),
          ),
        ).pipe(
          Effect.provide(
            TaskDetailThreads.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.mock(ThreadManagement.ThreadManagementService)({
                    streamDomainEvents: Stream.empty,
                  }),
                  Layer.succeed(PeerMcpClient.PeerMcpClient, {
                    call: (input) =>
                      Effect.suspend(() => {
                        expect(input.tool).toBe("t3_thread_read");
                        expect(input.environmentId).toBe("remote");
                        expect(input.arguments.threadId).toBe(threadId);
                        expect(input.limits.runtimeMode).toBe("approval-required");
                        expect(input.arguments.maxCharsPerItem).toBe(4000);
                        positions.push(input.arguments.afterPosition);
                        const position = positions.length - 1;
                        const page = decodeRemotePage({
                          thread: {
                            threadId: mode === "foreign" ? "hidden-thread" : threadId,
                            projectId: "remote-project",
                            title: "Draft",
                            createdBy: "agent",
                            creationSource: "mcp",
                            status: "idle",
                            latestRunId: null,
                            activeRunId: null,
                            providerInstanceId: "codex",
                            model: "test",
                            runtimeMode: "approval-required",
                            interactionMode: "default",
                            linkedPullRequest: null,
                            titleRegeneration: null,
                            branch: null,
                            worktreePath: null,
                            parentThreadId: null,
                            relationshipToParent: null,
                            runCount: 0,
                            itemCount: 2,
                            pendingRequestCount: 0,
                            archived: false,
                            settled: true,
                            settledAt: null,
                            snoozed: false,
                            snoozedUntil: null,
                            createdAt: "2026-11-29T00:00:00Z",
                            updatedAt: "2026-11-29T00:00:00Z",
                          },
                          recentRuns: [],
                          items: [
                            {
                              position,
                              visibility: "local",
                              sourceThreadId: mode === "foreign-item" ? "hidden-thread" : threadId,
                              itemId: `item-${position}`,
                              runId: null,
                              messageId: `message-${position}`,
                              createdBy: "agent",
                              creationSource: "mcp",
                              type: "assistant_message",
                              status: "completed",
                              title: null,
                              text: position === 0 ? "r".repeat(4000) : `Remote ${position}`,
                              textTruncated: position === 0,
                              updatedAt: "2026-11-29T00:00:00Z",
                            },
                          ],
                          nextPosition:
                            mode === "missing-cursor" ? null : mode === "stalled" ? 0 : position,
                          hasMore: position === 0,
                        });
                        return Effect.succeed(page as never);
                      }),
                  }),
                ),
              ),
            ),
          ),
        );
        if (mode === "pages") {
          expect(outcome).toMatchObject({
            _tag: "Success",
            success: [{ text: "r".repeat(4000), textTruncated: true }, { text: "Remote 1" }],
          });
          expect(positions).toEqual([-1, 0]);
        } else {
          expect(outcome).toMatchObject({
            _tag: "Failure",
            failure: { _tag: "TaskDetailThreadError" },
          });
          expect(positions).toEqual(mode === "stalled" ? [0] : [-1]);
        }
      }
    }),
);
