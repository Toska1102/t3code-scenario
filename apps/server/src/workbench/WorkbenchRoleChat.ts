import { hashTelemetryId } from "@t3tools/shared/telemetryId";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS, ROLE_CHAT_ORIGIN } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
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
import { ServerSettingsService } from "../serverSettings.ts";
import { WorkflowAgents } from "../workflows/WorkflowAgents.ts";
import { WorkflowStore } from "../workflows/WorkflowStore.ts";
import { GoalProject } from "./goalProjectLocation.ts";
import { WorkbenchDispatchStore } from "./WorkbenchDispatchStore.ts";
import { GoalDatabase, GoalError, GoalPersistence } from "./WorkbenchGoalStore.ts";
import { makeRoleBinding } from "./workbenchRoleBinding.ts";
import { makeRoleMemoryWorker } from "./workbenchRoleMemoryWorker.ts";
import { isSqliteBusy } from "./workbenchSqlite.ts";

type Chat = ReturnType<typeof createProjectRoleChat>;
export class WorkbenchRoleChat extends Context.Service<
  WorkbenchRoleChat,
  Pick<Chat, "roles" | "submit" | "feedback"> & { readonly awaitIdle: Effect.Effect<void> }
>()("t3/workbench/WorkbenchRoleChat") {}

const isGoalError = Schema.is(GoalError);
const isRoleChatError = Schema.is(ProjectRoleChatError);
const missingTask = (cause?: unknown) =>
  new ProjectRoleChatError({
    code: "not_found",
    message: "The task was not found in this project.",
    cause,
  });
const goalError = (cause: GoalError) => {
  if (cause.status === 404)
    return new ProjectRoleChatError({
      code: "not_found",
      message: "The project was not found.",
      cause,
    });
  if (cause.code === "not_executable")
    return new ProjectRoleChatError({
      code: "not_executable",
      message: "The selected AI role is unavailable. Check its agent connection and model.",
      cause,
    });
  return new ProjectRoleChatError({
    code: "storage_failed",
    message: "Could not read project chat context.",
    cause,
  });
};
const replyFailure = (message: string, cause?: unknown) =>
  new ProjectRoleChatError({
    code: "answer_failed",
    message,
    cause,
  });

const make = Effect.gen(function* () {
  const { database, roleMemoryEvents } = yield* GoalDatabase;
  const agents = yield* WorkflowAgents;
  const workspaces = yield* GoalProject;
  const manual = yield* WorkbenchDispatchStore;
  const workflows = yield* WorkflowStore;
  const settings = yield* ServerSettingsService;
  const bind = yield* makeRoleBinding;
  const { store: goals } = yield* GoalPersistence;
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
    kind: ProjectRoleChatInput["kind"],
    roleId: string,
  ) {
    if (anchor.taskKind === "manual") {
      const task = yield* manual.get(anchor.taskId).pipe(Effect.mapError(missingTask));
      if (task.projectId !== projectId) return yield* missingTask();
      if (kind === "feedback") return { taskTeamId: task.snapshot.teamId };
      const summary = `Task: ${(task.input.title ?? task.taskId).slice(0, 1_000)}\nTask status: ${task.status}`;
      if (!task.runId) return { summary };
      const run = yield* workflows.runByKey(task.executorName, task.dispatchKey);
      if (run?.run_id !== task.runId || Number(run.version) !== task.executorVersion)
        return yield* new ProjectRoleChatError({
          code: "storage_failed",
          message: "Could not read the task's recorded attempts.",
        });
      const stepNames = new Set(task.snapshot.steps.map(({ id }) => `step/${id}`));
      const steps = yield* workflows.steps(task.runId);
      const attempts = steps
        .filter(
          (step) =>
            step.kind === "agent" && stepNames.has(step.name.replace(/\/attempt\/[1-9]\d*$/, "")),
        )
        .slice(-8)
        .map((step) => {
          const excerpt = step.result_json ?? step.detail;
          return `${step.name}: ${step.status}${excerpt ? ` · ${excerpt.slice(0, 500)}` : ""}`;
        });
      return { summary: [summary, ...attempts].join("\n") };
    }
    const task = yield* Effect.try({
      try: () => goals.get(anchor.taskId),
      catch: (cause) =>
        isGoalError(cause) && cause.status === 404
          ? missingTask(cause)
          : new ProjectRoleChatError({
              code: "storage_failed",
              message: "Could not read the task.",
              cause,
            }),
    });
    if (task.projectId !== projectId) return yield* missingTask();
    if (kind === "feedback") {
      const types = new Set(
        task.steps.filter((step) => step.nodeId === roleId).map((step) => step.taskType),
      );
      const taskType = types.size === 1 ? types.values().next().value : undefined;
      const taskTeamId = task.executionContext?.teamId ?? task.teamId;
      return {
        ...(taskTeamId && { taskTeamId }),
        ...(taskType && { taskType }),
      };
    }
    return { summary: `Task: ${task.goal.slice(0, 1_000)}\nTask status: ${task.status}` };
  });
  const reply = Effect.fn("WorkbenchRoleChat.reply")(function* ({
    message,
    rolePrompt,
    model,
    directory,
    taskContext,
    history,
  }: RoleQuestion) {
    const instructions = [
      rolePrompt,
      `Answer the user's project chat question as ${message.roleName}. Reply in the user's language. Only answer the question. Do not start work, change plans or files, or record decisions.`,
      taskContext,
    ]
      .filter(Boolean)
      .join("\n\n");
    const question = `Question: ${message.text}`;
    const heading = "Recent project chat:\n";
    const basePrompt = `${instructions}\n\n${question}`;
    if (basePrompt.length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS)
      return yield* replyFailure("The question and role context exceed the provider input limit.");
    let remaining = PROVIDER_SEND_TURN_MAX_INPUT_CHARS - basePrompt.length - heading.length - 2;
    const context = [];
    for (const { kind, name, text } of history ?? []) {
      const line = `${kind}${name ? ` (${name})` : ""}: ${text}`;
      const length = line.length + (context.length ? 1 : 0);
      if (length > remaining) break;
      context.unshift(line);
      remaining -= length;
    }
    const prompt = context.length
      ? [instructions, heading + context.join("\n"), question].join("\n\n")
      : basePrompt;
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
  const learning = makeRoleMemoryWorker({ database, agents, workspaces, bind, context });
  const runMemory = (id: string) =>
    FiberMap.run(
      active,
      `memory/${id}`,
      learning
        .process(id)
        .pipe(Effect.catch((error) => Effect.logError("Role memory work remains pending", error))),
      { onlyIfMissing: true },
    );
  const recover = Effect.gen(function* () {
    yield* Effect.forEach(yield* chat.pending, run, { discard: true });
    yield* Effect.forEach(yield* learning.pending, runMemory, { discard: true });
  });
  const changes = yield* settings.subscribeChanges;
  const memoryEvents = yield* PubSub.subscribe(roleMemoryEvents);
  yield* Stream.fromSubscription(memoryEvents).pipe(
    Stream.runForEach((id) => runMemory(id).pipe(Effect.asVoid)),
    Effect.forkScoped,
  );
  yield* recover;
  yield* changes.pipe(
    Stream.runForEach(() =>
      recover.pipe(
        Effect.catch((error) => Effect.logWarning("Project chat recovery remains pending", error)),
      ),
    ),
    Effect.forkScoped,
  );
  const submit = Effect.fn("WorkbenchRoleChat.submit")(function* (
    projectId: string,
    actorId: string,
    input: ProjectRoleChatInput,
  ) {
    const receipt = yield* chat.submit(projectId, actorId, input);
    if (input.kind === "question") yield* run(receipt.messageId);
    else yield* runMemory(receipt.messageId);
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
