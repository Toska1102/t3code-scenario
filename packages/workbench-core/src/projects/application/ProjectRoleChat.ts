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
} from "../domain/ProjectRoleChat.ts";

export class ProjectRoleChatError extends Schema.TaggedError<ProjectRoleChatError>()(
  "ProjectRoleChatError",
  {
    code: Schema.Literals([
      "not_found",
      "not_executable",
      "request_conflict",
      "organization_changed",
      "answer_failed",
      "storage_failed",
    ]),
    message: Schema.String,
    cause: Schema.optional(Schema.Unknown),
  },
) {}

type Result<A> = Effect.Effect<A, ProjectRoleChatError>;

type RoleModel = { readonly instanceId: string; readonly model: string };

export interface RoleQuestion {
  readonly message: RoleChatMessage;
  readonly rolePrompt: string;
  readonly model: RoleModel;
  readonly directory: string | null;
  readonly taskContext?: string;
  readonly history?: readonly { kind: string; name: string; text: string }[];
}

export interface RoleChatReceipt {
  readonly actorId: string;
  readonly input: ProjectRoleChatInput;
  readonly messageId: string;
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
  readonly question: (messageId: string) => Result<RoleQuestion | undefined>;
  readonly finish: (messageId: string, message: RoleChatMessage) => Result<void>;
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
        organization: { readonly nodes: readonly OrgNode[] };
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
  reply: (question: RoleQuestion) => Result<string>;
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
        ports.bind(role).pipe(
          Effect.as([{ id: role.id, name: role.name }]),
          Effect.catchIf(
            (error) => error.code === "not_executable",
            () => Effect.succeed([]),
          ),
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
      return yield* new ProjectRoleChatError({
        code: "not_executable",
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
              ...(task?.summary && { taskContext: task.summary }),
            },
          }),
    });
    return yield* checkReceipt(saved, actorId, input);
  });

  const answer = Effect.fn("ProjectRoleChat.answer")(function* (id: string) {
    const question = yield* store.question(id);
    if (!question) return;
    const result = yield* Effect.result(ports.reply(question));
    yield* store.finish(id, {
      ...question.message,
      id: `${id}/answer`,
      questionId: id,
      actorId: result._tag === "Success" ? question.message.roleId : "workbench",
      kind: result._tag === "Success" ? "role_reply" : "role_failed",
      text: result._tag === "Success" ? result.success : result.failure.message,
    });
  });

  return { roles, submit, answer, pending: store.pending, feedback: store.feedback };
}

const isAiRole = (role: OrgNode) => role.type === "role" && role.assignee?.kind === "agent";

const checkReceipt = Effect.fn("ProjectRoleChat.checkReceipt")(function* (
  saved: RoleChatReceipt,
  actorId: string,
  input: ProjectRoleChatInput,
) {
  if (
    saved.actorId !== actorId ||
    saved.input.kind !== input.kind ||
    saved.input.roleId !== input.roleId ||
    saved.input.text !== input.text ||
    saved.input.task?.taskId !== input.task?.taskId ||
    saved.input.task?.taskKind !== input.task?.taskKind
  )
    return yield* new ProjectRoleChatError({
      code: "request_conflict",
      message: "This request ID already belongs to another chat message.",
    });
  return { messageId: saved.messageId };
});
