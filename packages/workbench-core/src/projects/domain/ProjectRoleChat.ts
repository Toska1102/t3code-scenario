export interface ProjectChatTaskAnchor {
  readonly taskId: string;
  readonly taskKind?: "manual" | undefined;
}

interface RoleChatInput {
  readonly requestId: string;
  readonly roleId: string;
  readonly text: string;
}

export type ProjectRoleChatInput = RoleChatInput &
  (
    | { readonly kind: "question"; readonly task?: ProjectChatTaskAnchor | undefined }
    | {
        readonly kind: "feedback";
        readonly task: ProjectChatTaskAnchor;
      }
  );

interface RoleChatMessageFields {
  readonly id: string;
  readonly projectId: string;
  readonly actorId: string;
  readonly roleId: string;
  readonly roleName: string;
  readonly text: string;
  readonly taskId?: string;
  readonly taskKind?: "manual" | undefined;
}

export type RoleChatMessage = RoleChatMessageFields &
  (
    | { readonly kind: "role_question" | "role_feedback" }
    | { readonly kind: "role_reply" | "role_failed"; readonly questionId: string }
  );

export interface ProjectRoleFeedback {
  readonly version: 1;
  readonly id: string;
  readonly projectId: string;
  readonly teamId: string;
  readonly roleId: string;
  readonly actorId: string;
  readonly task: ProjectChatTaskAnchor;
  readonly taskTeamId?: string;
  readonly taskType?: string;
  readonly text: string;
  readonly createdAt: string;
}
