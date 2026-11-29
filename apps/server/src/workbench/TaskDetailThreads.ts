import {
  EnvironmentId,
  OrchestratorMcpThreadReadResult,
  ProjectId,
  RunId,
  ThreadId,
  type TaskDetailMessage,
  type TaskDetailSnapshot,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";

export interface TaskThreadTarget {
  readonly projectId: string;
  readonly threadId: string;
  readonly environmentId: string | null;
}
export interface TaskActivityTarget extends TaskThreadTarget {
  readonly turnId: string;
  readonly stepId: string;
}

export class TaskDetailThreadError extends Schema.TaggedError<TaskDetailThreadError>()(
  "TaskDetailThreadError",
  { message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}
export class TaskDetailThreads extends Context.Service<
  TaskDetailThreads,
  {
    readonly history: (
      target: TaskThreadTarget,
      afterPosition?: number,
    ) => Effect.Effect<
      { readonly messages: ReadonlyArray<TaskDetailMessage>; readonly nextPosition: number | null },
      TaskDetailThreadError
    >;
    readonly nativeActivity?: (
      target: TaskActivityTarget,
    ) => Effect.Effect<TaskDetailSnapshot["activities"], TaskDetailThreadError>;
    readonly changes: Stream.Stream<string, TaskDetailThreadError>;
  }
>()("t3/workbench/TaskDetailThreads") {}

const failure = (cause: unknown) =>
  new TaskDetailThreadError({ message: "Thread history is unavailable", cause });
const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const peers = yield* PeerMcpClient.PeerMcpClient;
  const local = Effect.fn("TaskDetailThreads.local")(function* (target: TaskThreadTarget) {
    const shell = yield* threads
      .getThreadShell(ThreadId.make(target.threadId))
      .pipe(Effect.mapError(failure));
    if (shell !== null && (shell.projectId !== target.projectId || shell.deletedAt !== null))
      return yield* new TaskDetailThreadError({
        message: "Thread is not available in this project",
      });
    return shell;
  });
  return TaskDetailThreads.of({
    nativeActivity: Effect.fn("TaskDetailThreads.nativeActivity")(function* (target) {
      if (target.environmentId !== null) return [];
      const address = {
        projectId: ProjectId.make(target.projectId),
        threadId: ThreadId.make(target.threadId),
      };
      const runId = RunId.make(target.turnId);
      const projection = yield* threads.getProjectThreadRecords(address, ["runs", "attempts"], {
        runIds: [runId],
      });
      const run = projection.runs.find(
        (row) => row.id === runId && row.threadId === target.threadId,
      );
      if (!run) return [];
      const attempts = projection.attempts.filter((attempt) => attempt.runId === run.id);
      if (attempts.length === 0) return [];
      const { providerTurns, providerThreads } = yield* threads.getProjectThreadRecords(
        address,
        ["providerTurns", "providerThreads"],
        {
          providerTurnAttemptIds: attempts.map((attempt) => attempt.id),
          providerThreadIds: attempts.map((attempt) => attempt.providerThreadId),
        },
      );
      const attemptsById = new Map(attempts.map((attempt) => [attempt.id, attempt]));
      const providersById = new Map(providerThreads.map((thread) => [thread.id, thread]));
      return providerTurns.flatMap((turn) => {
        if (turn.promptDropped || turn.runAttemptId === null) return [];
        const attempt = attemptsById.get(turn.runAttemptId);
        const provider = providersById.get(turn.providerThreadId);
        if (
          !attempt ||
          attempt.providerThreadId !== turn.providerThreadId ||
          !provider ||
          provider.appThreadId !== target.threadId ||
          provider.providerInstanceId !== attempt.providerInstanceId ||
          turn.nodeId !== attempt.rootNodeId ||
          (turn.nativeTurnRef !== null && turn.nativeTurnRef.driver !== provider.driver) ||
          !["pi", "codex", "claudeAgent"].includes(provider.driver)
        )
          return [];
        const timestamp = turn.completedAt ?? turn.startedAt;
        if (!timestamp) return [];
        const actor =
          provider.driver === "pi" ? "Pi" : provider.driver === "codex" ? "Codex" : "Claude Code";
        return [
          {
            id: `native/${target.threadId}/${turn.id}`,
            kind: "step" as const,
            title: {
              pending: "提供方回合 · 待执行",
              running: "提供方回合 · 运行中",
              completed: "提供方回合 · 已完成",
              interrupted: "提供方回合 · 已中断",
              failed: "提供方回合 · 失败",
              cancelled: "提供方回合 · 已取消",
            }[turn.status],
            time: DateTime.formatIso(timestamp),
            actor,
            stepId: target.stepId,
          },
        ];
      });
    }, Effect.mapError(failure)),
    history: Effect.fn("TaskDetailThreads.history")(function* (target, afterPosition = -1) {
      if (target.environmentId !== null) {
        const messages: TaskDetailMessage[] = [];
        const page = yield* peers
          .call({
            environmentId: EnvironmentId.make(target.environmentId),
            tool: "t3_thread_read",
            limits: { runtimeMode: "approval-required", interactionMode: "default" },
            success: OrchestratorMcpThreadReadResult,
            arguments: {
              threadId: target.threadId,
              view: "messages",
              limit: 100,
              maxCharsPerItem: 4000,
              afterPosition,
            },
          })
          .pipe(Effect.mapError(failure));
        if (
          page.thread.threadId !== target.threadId ||
          page.items.some((item) => item.sourceThreadId !== target.threadId)
        )
          return yield* new TaskDetailThreadError({
            message: "Linked thread identity does not match",
          });
        for (const item of page.items) {
          if (item.type !== "user_message" && item.type !== "assistant_message") continue;
          messages.push({
            id: `${target.threadId}/${item.messageId ?? item.itemId}`,
            role: item.type === "user_message" ? "user" : "assistant",
            text: item.text ?? "",
            status: "sent",
            textTruncated: item.textTruncated,
          });
        }
        if (page.hasMore && (page.nextPosition === null || page.nextPosition <= afterPosition))
          return yield* new TaskDetailThreadError({
            message: "Linked thread history cursor did not advance",
          });
        return { messages, nextPosition: page.hasMore ? page.nextPosition : null };
      }
      const shell = yield* local(target);
      if (shell === null) {
        return yield* new TaskDetailThreadError({ message: "Linked thread no longer exists" });
      }
      const messages: TaskDetailMessage[] = [];
      const page = yield* threads
        .getTimelinePage(ThreadId.make(target.threadId), {
          limit: 100,
          view: "messages",
          afterPosition,
        })
        .pipe(Effect.mapError(failure));
      const owned = page.items.filter((row) => row.sourceThreadId === target.threadId);
      const ids = owned.flatMap(({ item }) =>
        item.type === "user_message" || item.type === "assistant_message" ? [item.messageId] : [],
      );
      const records = yield* threads
        .getProjectThreadRecords(
          {
            projectId: ProjectId.make(target.projectId),
            threadId: ThreadId.make(target.threadId),
          },
          ["messages"],
          { messageIds: ids },
        )
        .pipe(Effect.mapError(failure));
      const byId = new Map(records.messages.map((message) => [message.id, message]));
      for (const row of owned) {
        if (row.item.type !== "user_message" && row.item.type !== "assistant_message") continue;
        const message = byId.get(row.item.messageId);
        if (message && (message.role === "user" || message.role === "assistant"))
          messages.push({
            id: `${target.threadId}/${message.id}`,
            role: message.role,
            text: message.text.slice(0, 4000),
            status: "sent",
            textTruncated: message.text.length > 4000,
          });
      }
      const next = page.items.at(-1)?.position;
      if (page.hasMore && (next === undefined || next <= afterPosition))
        return yield* new TaskDetailThreadError({
          message: "Thread history cursor did not advance",
        });
      return { messages, nextPosition: page.hasMore ? next! : null };
    }),
    changes: threads.streamDomainEvents.pipe(
      Stream.map((event) => event.threadId),
      Stream.mapError(failure),
    ),
  });
});
export const layer = Layer.effect(TaskDetailThreads, make);
