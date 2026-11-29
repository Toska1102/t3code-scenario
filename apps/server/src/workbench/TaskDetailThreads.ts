import {
  EnvironmentId,
  OrchestratorMcpThreadReadResult,
  ProjectId,
  ThreadId,
  type TaskDetailMessage,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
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
