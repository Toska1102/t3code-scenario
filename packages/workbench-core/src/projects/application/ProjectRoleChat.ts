import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { RoleMemorySourceEvent } from "../../teams/application/RoleMemoryLearning.ts";
import type { OrgNode } from "../../teams/organization/Organization.ts";
import type {
  ProjectChatTaskAnchor,
  ProjectRoleChatInput,
  ProjectRoleFeedback,
  RoleChatMessage,
  RoleChatReplyAction,
} from "../domain/ProjectRoleChat.ts";

const errorFields = { message: Schema.String, cause: Schema.optional(Schema.Unknown) };

export class RoleChatNotFound extends Schema.TaggedError<RoleChatNotFound>()(
  "RoleChatNotFound",
  errorFields,
) {}
export class RoleChatUnavailable extends Schema.TaggedError<RoleChatUnavailable>()(
  "RoleChatUnavailable",
  errorFields,
) {}
export class RoleChatRequestConflict extends Schema.TaggedError<RoleChatRequestConflict>()(
  "RoleChatRequestConflict",
  errorFields,
) {}
export class RoleChatOrganizationChanged extends Schema.TaggedError<RoleChatOrganizationChanged>()(
  "RoleChatOrganizationChanged",
  errorFields,
) {}
export class RoleChatAnswerFailed extends Schema.TaggedError<RoleChatAnswerFailed>()(
  "RoleChatAnswerFailed",
  errorFields,
) {}
export class RoleChatStorageFailed extends Schema.TaggedError<RoleChatStorageFailed>()(
  "RoleChatStorageFailed",
  {
    ...errorFields,
    operation: Schema.String,
    projectId: Schema.optional(Schema.String),
    requestId: Schema.optional(Schema.String),
    messageId: Schema.optional(Schema.String),
    taskId: Schema.optional(Schema.String),
    roleId: Schema.optional(Schema.String),
  },
) {}

export const ProjectRoleChatError = Schema.Union([
  RoleChatNotFound,
  RoleChatUnavailable,
  RoleChatRequestConflict,
  RoleChatOrganizationChanged,
  RoleChatAnswerFailed,
  RoleChatStorageFailed,
]);
export type ProjectRoleChatError = typeof ProjectRoleChatError.Type;

type Result<A> = Effect.Effect<A, ProjectRoleChatError>;

type RoleModel = { readonly instanceId: string; readonly model: string };

export interface RoleQuestion {
  readonly message: RoleChatMessage;
  readonly rolePrompt: string;
  readonly model: RoleModel;
  readonly directory: string | null;
  readonly taskContext?: string;
  readonly history?: readonly { kind: string; name: string; text: string }[];
  /** True only for the project's configured root role: only Router answers may carry actions. */
  readonly router?: boolean;
  /** Set for a root question anchored to a goal task; the layer decides whether it is a draft. */
  readonly draftAnchor?: string;
}

export interface RoleChatReceipt {
  readonly actorId: string;
  readonly input: ProjectRoleChatInput;
  readonly messageId: string;
}

export interface RoleChatReplyText {
  readonly text: string;
  readonly taskId?: string;
  readonly action?: RoleChatReplyAction;
}

export interface RoleChatStore {
  readonly receipt: (projectId: string, requestId: string) => Result<RoleChatReceipt | undefined>;
  readonly accept: (entry: {
    receipt: RoleChatReceipt;
    message: RoleChatMessage;
    teamId: string;
    revision: number;
    question?: RoleQuestion;
    feedback?: ProjectRoleFeedback;
    learning?: RoleMemorySourceEvent;
  }) => Result<RoleChatReceipt>;
  readonly pending: Result<readonly string[]>;
  readonly claimQuestion: (messageId: string) => Result<
    | {
        question: RoleQuestion;
        interrupted: boolean;
      }
    | undefined
  >;
  readonly finish: (messageId: string, message: RoleChatMessage) => Result<void>;
  /** Appends a message without a queued question, e.g. an action receipt. */
  readonly record: (message: RoleChatMessage) => Result<void>;
  readonly feedback: (projectId: string) => Result<readonly ProjectRoleFeedback[]>;
}

export function createProjectRoleChat(ports: {
  store: RoleChatStore;
  messageId: (projectId: string, requestId: string) => string;
  context: (projectId: string) => Result<
    | {
        teamId: string;
        revision: number;
        project: string | null;
        organization: { readonly rootNodeId: string | null; readonly nodes: readonly OrgNode[] };
      }
    | undefined
  >;
  task: (
    projectId: string,
    task: ProjectChatTaskAnchor,
    kind: ProjectRoleChatInput["kind"],
    roleId: string,
  ) => Result<{ summary?: string; taskTeamId?: string; taskType?: string }>;
  bind: (role: OrgNode) => Result<RoleModel>;
  reply: (question: RoleQuestion) => Result<string | RoleChatReplyText>;
}) {
  const { store } = ports;
  const roles = Effect.fn("ProjectRoleChat.roles")(function* (
    projectId: string,
    kind: ProjectRoleChatInput["kind"] = "question",
  ) {
    const context = yield* ports.context(projectId);
    const candidates = context?.organization.nodes.filter(isAiRole) ?? [];
    if (kind === "feedback") return candidates.map(({ id, name }) => ({ id, name }));
    return yield* Effect.forEach(
      candidates,
      (role) =>
        ports
          .bind(role)
          .pipe(
            Effect.as([{ id: role.id, name: role.name }]),
            Effect.catchTags({ RoleChatUnavailable: () => Effect.succeed([]) }),
          ),
      { concurrency: 4 },
    ).pipe(Effect.map((groups) => groups.flat()));
  });

  const submit = Effect.fn("ProjectRoleChat.submit")(function* (
    projectId: string,
    actorId: string,
    input: ProjectRoleChatInput,
  ) {
    const previous = yield* store.receipt(projectId, input.requestId);
    if (previous) return yield* checkReceipt(previous, actorId, input);

    const context = yield* ports.context(projectId);
    const role = context?.organization.nodes.find(
      (node) => node.id === input.roleId && isAiRole(node),
    );
    if (!context || !role)
      return yield* new RoleChatUnavailable({
        message:
          input.kind === "feedback"
            ? "Select an AI role in this project."
            : "Select an executable AI role in this project.",
      });
    const task = input.task && (yield* ports.task(projectId, input.task, input.kind, role.id));
    const id = ports.messageId(projectId, input.requestId);
    const message: RoleChatMessage = {
      id,
      projectId,
      actorId,
      roleId: role.id,
      roleName: role.name,
      text: input.text,
      kind: input.kind === "question" ? "role_question" : "role_feedback",
      ...input.task,
    };
    const saved = yield* store.accept({
      receipt: { actorId, input, messageId: id },
      message,
      teamId: context.teamId,
      revision: context.revision,
      ...(input.kind === "feedback"
        ? {
            feedback: {
              version: 1,
              id,
              projectId,
              teamId: context.teamId,
              roleId: role.id,
              actorId,
              task: input.task,
              ...(task?.taskTeamId && { taskTeamId: task.taskTeamId }),
              ...(task?.taskType && { taskType: task.taskType }),
              text: input.text,
              createdAt: DateTime.formatIso(yield* DateTime.now),
            },
            ...(task?.taskTeamId === context.teamId && {
              learning: {
                source: {
                  kind: "feedback",
                  id,
                  actor: actorId,
                  projectId,
                  taskId: input.task.taskId,
                  ...(input.task.taskKind && { taskKind: input.task.taskKind }),
                },
                teamId: context.teamId,
                nodeId: role.id,
                roleName: role.name,
                text: input.text,
                ...(task.taskType && { taskType: task.taskType }),
              },
            }),
          }
        : {
            question: {
              message,
              rolePrompt: role.prompt,
              model: yield* ports.bind(role),
              directory: context.project,
              // Only the current organization root is the Router; other roles stay pure ask/answer.
              ...(input.kind === "question" &&
                !input.task &&
                context.organization.rootNodeId === role.id && { router: true }),
              ...(input.kind === "question" &&
                input.task &&
                !input.task.taskKind &&
                context.organization.rootNodeId === role.id && {
                  draftAnchor: input.task.taskId,
                }),
              ...(task?.summary && { taskContext: task.summary }),
            },
          }),
    });
    return yield* checkReceipt(saved, actorId, input);
  });

  const answer = Effect.fn("ProjectRoleChat.answer")(function* (id: string) {
    const claimed = yield* store.claimQuestion(id);
    if (!claimed) return;
    const { question, interrupted } = claimed;
    const result = yield* Effect.result(
      interrupted
        ? Effect.fail(
            new RoleChatAnswerFailed({
              message: "The answer was interrupted. Send the question again to retry.",
            }),
          )
        : ports.reply(question),
    );
    const text =
      result._tag === "Failure"
        ? result.failure.message
        : typeof result.success === "string"
          ? result.success
          : result.success.text;
    yield* store.finish(id, {
      ...question.message,
      id: `${id}/answer`,
      questionId: id,
      actorId: result._tag === "Success" ? question.message.roleId : "workbench",
      kind: result._tag === "Success" ? "role_reply" : "role_failed",
      text,
      ...(result._tag === "Success" &&
        typeof result.success === "object" && {
          ...(result.success.taskId && { taskId: result.success.taskId }),
          ...(result.success.action && { action: result.success.action }),
        }),
    });
  });

  return {
    roles,
    submit,
    answer,
    accept: store.accept,
    finish: store.finish,
    record: store.record,
    receipt: store.receipt,
    pending: store.pending,
    feedback: store.feedback,
  };
}

const isAiRole = (role: OrgNode) => role.type === "role" && role.assignee?.kind === "agent";

/**
 * Whether a stored chat receipt was created by a different request: a retry that
 * reuses a requestId for another message must fail instead of replaying. One
 * comparison shared by every submit path so conflict semantics cannot drift.
 */
export const roleChatReceiptConflicts = (
  saved: RoleChatReceipt,
  actorId: string,
  input: ProjectRoleChatInput,
): boolean =>
  saved.actorId !== actorId ||
  saved.input.kind !== input.kind ||
  saved.input.roleId !== input.roleId ||
  saved.input.text !== input.text ||
  saved.input.task?.taskId !== input.task?.taskId ||
  saved.input.task?.taskKind !== input.task?.taskKind ||
  (saved.input.kind === "question" &&
    input.kind === "question" &&
    saved.input.replyTo !== input.replyTo);

const checkReceipt = Effect.fn("ProjectRoleChat.checkReceipt")(function* (
  saved: RoleChatReceipt,
  actorId: string,
  input: ProjectRoleChatInput,
) {
  if (roleChatReceiptConflicts(saved, actorId, input))
    return yield* new RoleChatRequestConflict({
      message: "This request ID already belongs to another chat message.",
    });
  return { messageId: saved.messageId };
});
