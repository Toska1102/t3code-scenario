import { hashTelemetryId } from "@t3tools/shared/telemetryId";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS, ROLE_CHAT_ORIGIN } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { openProjectRoleChatStore } from "../../../../packages/workbench-adapters/src/sqlite/projectRoleChatStore.ts";
import {
  createProjectRoleChat,
  ProjectRoleChatError,
  type RoleQuestion,
} from "../../../../packages/workbench-core/src/projects/application/ProjectRoleChat.ts";
import type {
  ProjectChatTaskAnchor,
  ProjectRoleChatInput,
} from "../../../../packages/workbench-core/src/projects/domain/ProjectRoleChat.ts";
import { WorkflowAgents } from "../workflows/WorkflowAgents.ts";
import { GoalProject } from "./goalProjectLocation.ts";
import { WorkbenchDispatchStore } from "./WorkbenchDispatchStore.ts";
import { GoalDatabase, GoalError, openGoalStore } from "./WorkbenchGoalStore.ts";
import { makeRoleBinding } from "./workbenchRoleBinding.ts";
import { isSqliteBusy } from "./workbenchSqlite.ts";

type Chat = ReturnType<typeof createProjectRoleChat>;
export class WorkbenchRoleChat extends Context.Service<
  WorkbenchRoleChat,
  Pick<Chat, "roles" | "submit" | "feedback"> & { readonly awaitIdle: Effect.Effect<void> }
>()("t3/workbench/WorkbenchRoleChat") {}

const isGoalError = Schema.is(GoalError);
const isRoleChatError = Schema.is(ProjectRoleChatError);
const missingTask = () =>
  new ProjectRoleChatError({
    code: "not_found",
    message: "The task was not found in this project.",
  });
const goalError = (cause: GoalError) =>
  new ProjectRoleChatError({
    code:
      cause.status === 404
        ? "not_found"
        : cause.code === "not_executable"
          ? "not_executable"
          : "storage_failed",
    message: cause.message,
    cause,
  });
const replyFailure = (message: string, cause?: unknown) =>
  new ProjectRoleChatError({
    code: "answer_failed",
    message,
    cause,
  });

const make = Effect.gen(function* () {
  const { database } = yield* GoalDatabase;
  const agents = yield* WorkflowAgents;
  const workspaces = yield* GoalProject;
  const manual = yield* WorkbenchDispatchStore;
  const bind = yield* makeRoleBinding;
  const goals = openGoalStore(database);
  const context = (projectId: string) => {
    try {
      return goals.context(projectId);
    } catch (error) {
      if (isGoalError(error) && ["project_unbound", "organization_missing"].includes(error.code))
        return undefined;
      if (isGoalError(error)) throw goalError(error);
      throw error;
    }
  };
  const readContext = Effect.fn("WorkbenchRoleChat.context")((projectId: string) =>
    Effect.try({
      try: () => context(projectId),
      catch: (cause) =>
        isRoleChatError(cause)
          ? cause
          : new ProjectRoleChatError({
              code: "storage_failed",
              message: "Could not read the project organization.",
              cause,
            }),
    }),
  );
  const task = Effect.fn("WorkbenchRoleChat.task")(function* (
    projectId: string,
    anchor: ProjectChatTaskAnchor,
  ) {
    if (anchor.taskKind === "manual") {
      const task = yield* manual.get(anchor.taskId).pipe(Effect.mapError(missingTask));
      if (task.projectId !== projectId || !(yield* manual.isVisible(projectId, anchor.taskId)))
        return yield* missingTask();
      return `Task ${task.taskId}\nTask status: ${task.status}`;
    }
    const task = yield* Effect.try({
      try: () => goals.get(anchor.taskId),
      catch: (cause) =>
        isGoalError(cause)
          ? goalError(cause)
          : new ProjectRoleChatError({
              code: "storage_failed",
              message: "Could not read the task.",
              cause,
            }),
    });
    if (task.projectId !== projectId) return yield* missingTask();
    return `Task: ${task.goal.slice(0, 1_000)}\nTask status: ${task.status}`;
  });
  const reply = Effect.fn("WorkbenchRoleChat.reply")(function* ({
    message,
    rolePrompt,
    model,
    directory,
    taskContext,
  }: RoleQuestion) {
    const prompt = [
      rolePrompt,
      `Answer the user's project chat question as ${message.roleName}. Reply in the user's language. Only answer the question. Do not start work, change plans or files, or record decisions.`,
      taskContext,
      `Question: ${message.text}`,
    ]
      .filter(Boolean)
      .join("\n\n");
    if (prompt.length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS)
      return yield* replyFailure("The question and role context exceed the provider input limit.");
    const project = yield* workspaces
      .resolve(message.projectId, directory, message.text.slice(0, 100))
      .pipe(
        Effect.mapError((cause) => replyFailure("Could not open the project workspace.", cause)),
      );
    const origin = { runId: message.id, workflow: ROLE_CHAT_ORIGIN, step: "role-question" };
    const turn = yield* agents
      .start({
        key: message.id,
        origin,
        title: `@${message.roleName}: ${message.text.slice(0, 100)}`,
        prompt,
        model,
        outputSchema: undefined,
        project,
        thread: undefined,
        environment: undefined,
        launch: { runtimeMode: "approval-required" },
      })
      .pipe(
        Effect.mapError((cause) =>
          replyFailure("Could not start the role's answer. Check its agent connection.", cause),
        ),
      );
    const result = yield* agents
      .result(turn)
      .pipe(Effect.mapError((cause) => replyFailure("Could not read the role's answer.", cause)));
    if (result.ending !== "completed" || !result.reply.trim())
      return yield* replyFailure("The role did not return an answer.");
    return result.reply;
  });
  const store = openProjectRoleChatStore(database, context);
  const retryWrite = <A>(action: Effect.Effect<A, ProjectRoleChatError>) =>
    action.pipe(
      Effect.retry({
        while: (error) => isSqliteBusy(error.cause),
        schedule: Schedule.spaced("25 millis"),
        times: 200,
      }),
    );
  const chat = createProjectRoleChat({
    store: {
      ...store,
      accept: (entry) => retryWrite(store.accept(entry)),
      finish: (id, message) => retryWrite(store.finish(id, message)),
    },
    context: readContext,
    task,
    bind: (role) => bind(role).pipe(Effect.mapError(goalError)),
    reply,
    messageId: (projectId, requestId) =>
      `workbench-role-chat/${hashTelemetryId(JSON.stringify([projectId, requestId]))}`,
  });
  const active = yield* FiberMap.make<string, void, never>();
  const run = (messageId: string) =>
    FiberMap.run(
      active,
      messageId,
      chat
        .answer(messageId)
        .pipe(
          Effect.catch((error) =>
            Effect.logError("Project chat answer could not be persisted", error),
          ),
        ),
      { onlyIfMissing: true },
    );
  yield* Effect.forEach(yield* chat.pending, run, { discard: true });
  const submit = Effect.fn("WorkbenchRoleChat.submit")(function* (
    projectId: string,
    actorId: string,
    input: ProjectRoleChatInput,
  ) {
    const receipt = yield* chat.submit(projectId, actorId, input);
    if (input.kind === "question") yield* run(receipt.messageId);
    return receipt;
  });
  return WorkbenchRoleChat.of({
    roles: chat.roles,
    submit,
    feedback: chat.feedback,
    awaitIdle: FiberMap.awaitEmpty(active),
  });
});

export const layer = Layer.effect(WorkbenchRoleChat, make);
