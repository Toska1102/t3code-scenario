import { goalChatMessages, goalChatNotice } from "../domain/ProjectChat.ts";

type PendingMessage = ReturnType<typeof goalChatMessages>[number];
type Message = PendingMessage & { readonly createdAt: string };

export interface ProjectChatStore {
  read(projectId: string): readonly Message[] | undefined;
  append(message: PendingMessage): void;
}

export function createProjectChat(store: ProjectChatStore) {
  return {
    read(projectId: string) {
      const messages = store.read(projectId);
      return messages && ({ version: 1, messages } as const);
    },
    recordGoalChange(...change: Parameters<typeof goalChatMessages>) {
      for (const message of goalChatMessages(...change)) store.append(message);
    },
    recordGoalNotice(...notice: Parameters<typeof goalChatNotice>) {
      store.append(goalChatNotice(...notice));
    },
  };
}
