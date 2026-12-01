import { ManualRootConversationSnapshot, type SendWorkbenchGoalMessage } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { workbenchFetch } from "../http";
import { readResponse } from "./productClient";

const rootPath = (projectId: string, taskId: string) =>
  `/api/workbench/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}/root-conversation`;
const decode = Schema.decodeUnknownSync(ManualRootConversationSnapshot);

async function post(path: string, taskId: string, body: object, signal: AbortSignal) {
  const receipt = await readResponse<{ taskId: string }>(
    await workbenchFetch(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal,
    }),
  );
  if (receipt.taskId !== taskId) throw new Error("回执不属于当前任务，请重试原提交。");
}

export const manualRootClient = {
  async read(projectId: string, taskId: string, signal: AbortSignal) {
    const snapshot = decode(
      await readResponse(
        await workbenchFetch(rootPath(projectId, taskId), {
          cache: "no-store",
          signal,
        }),
      ),
    );
    if (snapshot.taskId !== taskId) throw new Error("无法读取当前任务的会话记录。");
    return snapshot;
  },
  message(
    projectId: string,
    taskId: string,
    input: typeof SendWorkbenchGoalMessage.Type,
    signal: AbortSignal,
  ) {
    return post(`${rootPath(projectId, taskId)}/messages`, taskId, input, signal);
  },
  retry(projectId: string, taskId: string, signal: AbortSignal) {
    return post(`${rootPath(projectId, taskId)}/retry`, taskId, {}, signal);
  },
};
