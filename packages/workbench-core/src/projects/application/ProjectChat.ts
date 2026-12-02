import { adjustmentChatMessage, goalChatMessages, goalChatNotice } from "../domain/ProjectChat.ts";
import type { RoleChatMessage } from "../domain/ProjectRoleChat.ts";

export type ProjectChatCursor = { before: number } | { after: number } | undefined;

type PendingMessage = (
  | ReturnType<typeof goalChatMessages>[number]
  | ReturnType<typeof adjustmentChatMessage>
) & {
  readonly taskKind?: "manual";
};

export interface ProjectChatPage {
  readonly version: 1;
  readonly before?: number;
  readonly after?: number;
  readonly messages: readonly ((PendingMessage | RoleChatMessage) & {
    readonly createdAt: string;
  })[];
}

export interface ProjectChatStore {
  has(id: string): boolean;
  append(message: PendingMessage | RoleChatMessage, createdAt?: string): void;
}

export function createProjectChat(store: ProjectChatStore) {
  return {
    hasGoalNotice(...notice: Parameters<typeof goalChatNotice>) {
      return store.has(goalChatNotice(...notice).id);
    },
    recordGoalChange(...change: Parameters<typeof goalChatMessages>) {
      for (const message of goalChatMessages(...change)) store.append(message);
    },
    recordGoalNotice(...notice: Parameters<typeof goalChatNotice>) {
      store.append(goalChatNotice(...notice));
    },
    recordAdjustment(...adjustment: Parameters<typeof adjustmentChatMessage>) {
      store.append(adjustmentChatMessage(...adjustment));
    },
    recordManualReview(
      projectId: string,
      record: { taskId: string; stepId: string; attempt: number },
      title: string,
    ) {
      store.append({
        ...goalChatNotice(
          { taskId: record.taskId, projectId },
          {
            kind: "review",
            text: title,
            step: { id: record.stepId, attempt: record.attempt },
          },
        ),
        taskKind: "manual",
      });
    },
  };
}
