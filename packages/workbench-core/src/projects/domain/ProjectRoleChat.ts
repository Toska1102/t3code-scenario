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
    | {
        readonly kind: "question";
        readonly task?: ProjectChatTaskAnchor | undefined;
        readonly replyTo?: string | undefined;
      }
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
    | {
        readonly kind: "role_reply" | "role_failed";
        readonly questionId: string;
        readonly action?: RoleChatReplyAction | undefined;
      }
  );

/** Structured outcome of a role reply: a card the UI can act on without re-reading the text. */
export interface RoleChatReplyAction {
  readonly kind: "draft" | "new_task" | "start" | "preview" | "suggestions";
  readonly planVersionId?: string;
  readonly items?:
    | readonly {
        readonly taskId: string;
        readonly stepId?: string;
        readonly target: string;
        readonly source?: string;
      }[]
    | undefined;
}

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
