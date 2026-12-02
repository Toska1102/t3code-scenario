import {
  TaskDetailStatus,
  type TaskDetailHistoryCursor,
  type TaskDetailHistoryPage,
  type TaskDetailHistoryRequest,
  type TaskDetailResult,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { WorkflowDispatchDefinition } from "../../../../../packages/workbench-contracts/src/workflow/dispatch";
import { workbenchFetch } from "../../http";
import { readResponse } from "../../projects/productClient";
import type { ChatMessage } from "./conversations";
import type { ConversationScope, TaskDetailSnapshot } from "./domain";
import type { TaskDetailEventPort, TaskDetailPorts, TaskSummary } from "./ports";

const isTaskDetailStatus = Schema.is(TaskDetailStatus);

export function readTaskDetailSnapshot(input: unknown, taskId: string): TaskDetailSnapshot {
  const value = input as Partial<TaskDetailSnapshot> | null;
  if (
    value?.taskId !== taskId ||
    !Array.isArray(value.graph?.steps) ||
    !Array.isArray(value.graph.edges) ||
    !Array.isArray(value.activities) ||
    !Array.isArray(value.conversations) ||
    typeof value.workflowVersion !== "string" ||
    typeof value.agentTrail?.available !== "boolean" ||
    !isTaskDetailStatus(value.status) ||
    value.conversations.some((entry) => entry?.scope?.taskId !== taskId)
  )
    throw new Error("任务数据不完整或不属于当前任务，请重新读取。");
  return value as TaskDetailSnapshot;
}

export async function readTaskHistory<Page extends TaskDetailHistoryPage = TaskDetailHistoryPage>(
  path: string,
  transport: typeof fetch = workbenchFetch,
  signal?: AbortSignal,
  onPage?: (messages: readonly ChatMessage[], page: Page) => void,
) {
  const [base, search] = path.split("?");
  const query = new URLSearchParams(search);
  const messages = new Map<string, ChatMessage>();
  const cursors = new Set<string>();
  for (;;) {
    const page = await readResponse<Page>(
      await transport(`${base}${query.size ? `?${query}` : ""}`, {
        credentials: "same-origin",
        cache: "no-store",
        ...(signal ? { signal } : {}),
      }),
    );
    signal?.throwIfAborted();
    if (!Array.isArray(page.messages) || !("nextCursor" in page))
      throw new Error("会话记录不完整，请重试。");
    for (const message of page.messages) messages.set(message.id, message);
    onPage?.(page.messages, page);
    if (page.nextCursor === null) return [...messages.values()];
    const cursor = JSON.stringify(page.nextCursor);
    if (cursors.has(cursor)) throw new Error("会话分页未前进，请重新读取。");
    cursors.add(cursor);
    query.set("stepIndex", String(page.nextCursor.stepIndex));
    query.set("afterPosition", String(page.nextCursor.afterPosition));
    query.set("binding", page.nextCursor.binding);
  }
}

export function createTaskDetailClient(
  projectId: string,
  transport: typeof fetch = workbenchFetch,
) {
  const base = `/api/workbench/projects/${encodeURIComponent(projectId)}/tasks`;
  const taskPath = (taskId: string) => `${base}/${encodeURIComponent(taskId)}`;
  async function read<Value>(path: string, signal?: AbortSignal): Promise<Value> {
    return readResponse<Value>(
      await transport(path, {
        credentials: "same-origin",
        cache: "no-store",
        ...(signal ? { signal } : {}),
      }),
    );
  }
  async function snapshot(taskId: string, signal?: AbortSignal) {
    const value = await read<TaskDetailSnapshot>(taskPath(taskId), signal);
    return readTaskDetailSnapshot(value, taskId);
  }
  async function readHistoryPage(
    scope: TaskDetailHistoryRequest,
    cursor?: TaskDetailHistoryCursor,
    signal?: AbortSignal,
  ) {
    if (scope.kind === "project-assistant") throw new Error("内部任务会话只读，请返回项目助手。");
    const query = new URLSearchParams({ kind: scope.kind });
    if (scope.stepId !== null) query.set("stepId", scope.stepId);
    if (scope.attempt !== undefined) query.set("attempt", String(scope.attempt));
    if (cursor) {
      query.set("stepIndex", String(cursor.stepIndex));
      query.set("afterPosition", String(cursor.afterPosition));
      query.set("binding", cursor.binding);
    }
    const page = await read<TaskDetailHistoryPage>(
      `${taskPath(scope.taskId)}/messages?${query}`,
      signal,
    );
    if (!Array.isArray(page.messages) || !("nextCursor" in page))
      throw new Error("会话记录不完整，请重试。");
    if (page.nextCursor && JSON.stringify(page.nextCursor) === JSON.stringify(cursor))
      throw new Error("会话分页未前进，请重新读取。");
    return {
      ...page,
      messages: [...new Map(page.messages.map((message) => [message.id, message])).values()],
    };
  }
  const events: TaskDetailEventPort = {
    subscribe(taskId, handlers) {
      let closed = false;
      let generation = 0;
      let failures = 0;
      let retry: AbortController | undefined;
      let connection: AbortController | undefined;
      async function connect(current: number) {
        const controller = new AbortController();
        connection = controller;
        try {
          const response = await transport(`${taskPath(taskId)}/events`, {
            credentials: "same-origin",
            cache: "no-store",
            headers: { accept: "text/event-stream" },
            signal: controller.signal,
          });
          if (!response.ok) await readResponse(response);
          if (!response.body) throw new Error("任务事件流不可用。");
          if (closed || current !== generation) {
            await response.body.cancel();
            return;
          }
          const reader = response.body.getReader();
          const abort = () => {
            void reader.cancel().catch(() => undefined);
          };
          controller.signal.addEventListener("abort", abort, { once: true });
          handlers.onGap();
          try {
            const decoder = new TextDecoder();
            let buffer = "";
            for (;;) {
              const chunk = await reader.read();
              if (closed || current !== generation) return;
              if (chunk.done) throw new Error("任务连接已断开，正在重新连接…");
              buffer = (buffer + decoder.decode(chunk.value, { stream: true })).replace(
                /\r\n/g,
                "\n",
              );
              let boundary = buffer.indexOf("\n\n");
              while (boundary !== -1) {
                const frame = buffer.slice(0, boundary);
                buffer = buffer.slice(boundary + 2);
                const event = frame
                  .split("\n")
                  .find((line) => line.startsWith("event:"))
                  ?.slice(6)
                  .trim();
                if (event === "transport-error") throw new Error("任务事件流中断，正在重新连接…");
                if (event) {
                  failures = 0;
                  handlers.onGap();
                }
                boundary = buffer.indexOf("\n\n");
              }
            }
          } finally {
            controller.signal.removeEventListener("abort", abort);
            await reader.cancel().catch(() => undefined);
            reader.releaseLock();
          }
        } catch (cause) {
          if (closed || current !== generation) return;
          handlers.onTransportError(cause instanceof Error ? cause.message : "任务连接失败。");
          if (
            cause &&
            typeof cause === "object" &&
            "status" in cause &&
            [401, 403, 404].includes(Number(cause.status))
          )
            return;
          retry = new AbortController();
          void Effect.runPromise(Effect.sleep(Math.min(1000 * 2 ** failures++, 30_000)), {
            signal: retry.signal,
          }).then(reconnect, () => undefined);
        }
      }
      function reconnect() {
        if (closed) return;
        retry?.abort();
        generation += 1;
        connection?.abort();
        void connect(generation);
      }
      function visible() {
        if (document.visibilityState === "visible") reconnect();
      }
      window.addEventListener("online", reconnect);
      document.addEventListener("visibilitychange", visible);
      reconnect();
      return {
        close() {
          closed = true;
          generation += 1;
          retry?.abort();
          connection?.abort();
          window.removeEventListener("online", reconnect);
          document.removeEventListener("visibilitychange", visible);
        },
      };
    },
  };
  return {
    snapshot,
    async stepDetails(
      taskId: string,
      stepId: string,
      attempt: number | undefined,
      signal: AbortSignal,
    ) {
      const { messages, stepDetails, historyError } = await readHistoryPage(
        { taskId, kind: "step-thread", stepId, ...(attempt !== undefined && { attempt }) },
        undefined,
        signal,
      );
      return {
        ...stepDetails,
        input: messages.find((message) => message.role === "user"),
        historyError,
      };
    },
    tasks: (signal?: AbortSignal) => read<TaskSummary[]>(base, signal),
    async version(taskId: string, signal?: AbortSignal) {
      const value = await read<WorkflowDispatchDefinition["snapshot"]>(
        `${taskPath(taskId)}/workflow-version`,
        signal,
      );
      if (value.projectId !== projectId) throw new Error("工作流版本不属于当前项目。");
      return value;
    },
    async result(taskId: string, signal?: AbortSignal): Promise<TaskDetailResult | null> {
      const response = await transport(`${taskPath(taskId)}/execution/result`, {
        credentials: "same-origin",
        cache: "no-store",
        ...(signal ? { signal } : {}),
      });
      if (!response.ok) await readResponse(response);
      return response.json();
    },
    ports: {
      snapshot: { fetchSnapshot: snapshot },
      events,
      conversations: {
        listMessages: async (scope: ConversationScope, signal?: AbortSignal) =>
          (await readHistoryPage(scope, undefined, signal)).messages,
        readHistoryPage,
        sendMessage: async (_scope: ConversationScope, _text: string) => {
          throw new Error("内部任务会话只读。");
        },
      },
    } satisfies TaskDetailPorts,
  };
}
