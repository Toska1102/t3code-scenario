import {
  EnvironmentId,
  OrchestratorMcpThreadReadResult,
  ProjectId,
  RunId,
  ThreadId,
  type TaskDetailAttemptEvidence,
  type TaskDetailMessage,
  type TaskDetailSnapshot,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import { AgentTrail } from "./AgentTrailService.ts";
import type { AgentTrailCall, AgentTrailRead, AgentTrailSession } from "./agentTrail.ts";

const noAgentTrail = { status: "unlinked", activities: [] } as const;
const MAX_NATIVE_TOOL_ACTIVITIES = 8;

export interface TaskThreadTarget {
  readonly projectId: string;
  readonly threadId: string;
  readonly environmentId: string | null;
}
export interface TaskActivityTarget extends TaskThreadTarget {
  readonly turnId: string;
  readonly stepId: string;
  readonly notBefore?: string;
}

export interface TaskAttemptThreadActivity {
  readonly native: TaskDetailSnapshot["activities"];
  readonly external: AgentTrailRead;
  readonly waitReason?: Extract<
    TaskDetailAttemptEvidence["waitReason"],
    "approval" | "input" | "tool"
  >;
  readonly currentAction?: string;
  readonly lastActivityAt?: string;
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
    readonly activity?: (
      target: TaskActivityTarget,
    ) => Effect.Effect<TaskAttemptThreadActivity, TaskDetailThreadError>;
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
  const agentTrail = yield* Effect.serviceOption(AgentTrail);
  return TaskDetailThreads.of({
    activity: Effect.fn("TaskDetailThreads.activity")(function* (target) {
      const empty = { native: [], external: noAgentTrail };
      if (target.environmentId !== null) return empty;
      const address = {
        projectId: ProjectId.make(target.projectId),
        threadId: ThreadId.make(target.threadId),
      };
      const runId = RunId.make(target.turnId);
      const projection = yield* threads.getProjectThreadRecords(address, ["runs", "attempts"], {
        runIds: [runId],
      });
      const matchingRuns = projection.runs.filter(
        (row) => row.id === runId && row.threadId === target.threadId,
      );
      const run = matchingRuns[0];
      const notBefore = target.notBefore === undefined ? undefined : Date.parse(target.notBefore);
      if (
        !run ||
        matchingRuns.length !== 1 ||
        (notBefore !== undefined && !(DateTime.toEpochMillis(run.requestedAt) >= notBefore))
      )
        return empty;
      let latest = run.completedAt ?? run.startedAt ?? run.requestedAt;
      const recordTime = (time: typeof latest) => {
        if (DateTime.toEpochMillis(time) > DateTime.toEpochMillis(latest)) latest = time;
      };
      const attempts = projection.attempts.filter((attempt) => attempt.runId === run.id);
      if (attempts.length === 0) return { ...empty, lastActivityAt: DateTime.formatIso(latest) };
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
      const uniqueBindings =
        attemptsById.size === attempts.length && providersById.size === providerThreads.length;
      const externalTurns = new Map<
        string,
        {
          readonly session: AgentTrailSession;
          readonly driver: string;
          readonly providerThreadId: string;
          readonly startedAt: number;
          readonly completedAt: number | null;
        }
      >();
      const ambiguousTurns = new Set<string>();
      const seenTurns = new Set<string>();
      const rootTurnsByAttempt = new Map<string, number>();
      for (const turn of providerTurns) {
        if (turn.runAttemptId === null) continue;
        const attempt = attemptsById.get(turn.runAttemptId);
        if (
          attempt?.rootNodeId === turn.nodeId &&
          attempt.providerThreadId === turn.providerThreadId
        ) {
          rootTurnsByAttempt.set(attempt.id, (rootTurnsByAttempt.get(attempt.id) ?? 0) + 1);
        }
      }
      const nativeTurns = new Map<
        string,
        {
          providerThreadId: string;
          actor: string;
          running: boolean;
          ordinal: number;
          attempt: number;
        }
      >();
      const native: TaskDetailSnapshot["activities"][number][] = providerTurns.flatMap((turn) => {
        if (seenTurns.has(turn.id)) ambiguousTurns.add(turn.id);
        seenTurns.add(turn.id);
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
          (turn.nativeTurnRef !== null && turn.nativeTurnRef.driver !== provider.driver)
        )
          return [];
        const timestamp = turn.completedAt ?? turn.startedAt;
        if (!timestamp) return [];
        const actor =
          provider.driver === "pi"
            ? "Pi"
            : provider.driver === "codex"
              ? "Codex"
              : provider.driver === "claudeAgent"
                ? "Claude Code"
                : "T3";
        const pinnedTurn =
          attempt.providerTurnId === turn.id ||
          (attempt.providerTurnId === null && rootTurnsByAttempt.get(attempt.id) === 1);
        nativeTurns.set(turn.id, {
          providerThreadId: provider.id,
          actor,
          running:
            uniqueBindings &&
            pinnedTurn &&
            (run.status === "running" || run.status === "waiting") &&
            run.activeAttemptId === attempt.id &&
            attempt.status === "running" &&
            turn.status === "running" &&
            turn.completedAt === null,
          ordinal: turn.ordinal,
          attempt: attempt.attemptOrdinal,
        });
        recordTime(timestamp);
        const nativeThread = turn.nativeThreadRef;
        const pinnedSession = nativeThread?.nativeId ?? attempt.nativeThreadId;
        const consistentSession =
          nativeThread === undefined ||
          (nativeThread.driver === provider.driver &&
            nativeThread.strength === "strong" &&
            nativeThread.nativeId !== null &&
            (attempt.nativeThreadId === undefined ||
              nativeThread.nativeId === attempt.nativeThreadId));
        if (
          uniqueBindings &&
          pinnedTurn &&
          consistentSession &&
          turn.startedAt &&
          pinnedSession &&
          !pinnedSession.startsWith("pending:") &&
          provider.ownerNodeId === null &&
          run.providerInstanceId === attempt.providerInstanceId
        ) {
          const session: AgentTrailSession | undefined =
            provider.driver === "pi"
              ? turn.piSessionMatchKey && nativeThread?.nativeId === pinnedSession
                ? {
                    actor: "pi",
                    matchKey: turn.piSessionMatchKey,
                    threadId: target.threadId,
                    resumePath: pinnedSession,
                  }
                : undefined
              : provider.driver === "codex" || provider.driver === "claudeAgent"
                ? { actor: provider.driver === "codex" ? "codex" : "claude", id: pinnedSession }
                : undefined;
          if (session) {
            externalTurns.set(turn.id, {
              session,
              driver: provider.driver,
              providerThreadId: provider.id,
              startedAt: DateTime.toEpochMillis(turn.startedAt),
              completedAt:
                turn.completedAt === null ? null : DateTime.toEpochMillis(turn.completedAt),
            });
          }
        }
        return [
          {
            id: `native/${target.threadId}/${attempt.attemptOrdinal}/${turn.ordinal}/${target.turnId}`,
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
      if (!nativeTurns.size) {
        return { native, external: noAgentTrail, lastActivityAt: DateTime.formatIso(latest) };
      }
      const items = yield* threads
        .getProjectThreadRecords(address, ["turnItems", "runtimeRequests"], {
          runtimeRequestStatuses: ["pending"],
          turnItemRunId: run.id,
          turnItemTypes: [
            "command_execution",
            "file_change",
            "file_search",
            "web_search",
            "dynamic_tool",
          ],
        })
        .pipe(Effect.orElseSucceed(() => undefined));
      const calls: AgentTrailCall[] = [];
      const toolActivity: TaskDetailSnapshot["activities"][number][] = [];
      for (const item of items?.turnItems ?? []) {
        if (item.providerTurnId === null || ambiguousTurns.has(item.providerTurnId)) continue;
        const nativeTurn = nativeTurns.get(item.providerTurnId);
        if (
          !nativeTurn ||
          item.threadId !== target.threadId ||
          item.runId !== run.id ||
          item.providerThreadId !== nativeTurn.providerThreadId ||
          !item.startedAt
        )
          continue;
        recordTime(item.updatedAt);
        const active =
          nativeTurn.running &&
          item.completedAt === null &&
          (item.status === "running" || item.status === "waiting");
        const action = {
          command_execution: "运行命令",
          file_change: "修改文件",
          file_search: "搜索文件",
          web_search: "网页搜索",
          dynamic_tool: "工具调用",
        }[
          item.type as
            | "command_execution"
            | "file_change"
            | "file_search"
            | "web_search"
            | "dynamic_tool"
        ];
        if (action)
          toolActivity.push({
            id: `t3-tool/${target.threadId}/${target.turnId}/${nativeTurn.attempt}/${nativeTurn.ordinal}/${item.ordinal}`,
            kind: "step",
            title: active ? `${action} · 等待返回` : action,
            time: DateTime.formatIso(item.completedAt ?? item.startedAt),
            actor: nativeTurn.actor,
            stepId: target.stepId,
            active,
          });
        const binding = externalTurns.get(item.providerTurnId);
        if (
          !binding ||
          item.threadId !== target.threadId ||
          item.runId !== run.id ||
          item.providerThreadId !== binding.providerThreadId ||
          item.parentItemId !== null ||
          item.nativeItemRef?.driver !== binding.driver ||
          item.nativeItemRef.strength !== "strong" ||
          !item.nativeItemRef.nativeId ||
          !item.startedAt
        )
          continue;
        calls.push({
          session: binding.session,
          callId: item.nativeItemRef.nativeId,
          itemId: item.id,
          startedAt: Math.max(binding.startedAt, DateTime.toEpochMillis(item.startedAt)),
          completedAt:
            item.completedAt === null
              ? binding.completedAt
              : Math.min(binding.completedAt ?? Infinity, DateTime.toEpochMillis(item.completedAt)),
        });
      }
      toolActivity.sort((left, right) => right.time.localeCompare(left.time));
      const activeTool = toolActivity.find((activity) => activity.active);
      let waitReason: TaskAttemptThreadActivity["waitReason"] = activeTool && "tool";
      for (const request of items?.runtimeRequests ?? []) {
        if (
          request.status !== "pending" ||
          request.providerTurnId === null ||
          ambiguousTurns.has(request.providerTurnId) ||
          !nativeTurns.get(request.providerTurnId)?.running ||
          request.kind === "dynamic_tool_call" ||
          request.kind === "auth_refresh"
        )
          continue;
        recordTime(request.createdAt);
        if (waitReason !== "approval")
          waitReason = request.kind === "user_input" ? "input" : "approval";
      }
      const facts = {
        native: [...native, ...toolActivity.slice(0, MAX_NATIVE_TOOL_ACTIVITIES)],
        lastActivityAt: DateTime.formatIso(latest),
        ...(waitReason && { waitReason }),
        ...(waitReason === "tool" && activeTool && { currentAction: activeTool.title }),
      };
      if (calls.length === 0 || Option.isNone(agentTrail))
        return { ...facts, external: noAgentTrail };
      const external = yield* agentTrail.value
        .read({
          projectId: address.projectId,
          worktreePath: projection.thread.worktreePath,
          stepId: target.stepId,
          calls,
        })
        .pipe(Effect.orElseSucceed(() => ({ status: "not_connected" as const, activities: [] })));
      return { ...facts, external };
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
