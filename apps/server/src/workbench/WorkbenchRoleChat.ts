import { hashTelemetryId } from "@t3tools/shared/telemetryId";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS, ProviderInstanceId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { openProjectRoleChatStore } from "../../../../packages/workbench-adapters/src/sqlite/projectRoleChatStore.ts";
import {
  createProjectRoleChat,
  ProjectRoleChatError,
  RoleChatAnswerFailed,
  RoleChatNotFound,
  RoleChatStorageFailed,
  RoleChatUnavailable,
  type RoleQuestion,
} from "../../../../packages/workbench-core/src/projects/application/ProjectRoleChat.ts";
import type {
  ProjectChatTaskAnchor,
  ProjectRoleChatInput,
} from "../../../../packages/workbench-core/src/projects/domain/ProjectRoleChat.ts";
import type { OrgNode } from "../../../../packages/workbench-core/src/teams/organization/Organization.ts";
import { ProviderInstanceRegistry } from "../provider/ProviderInstanceRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { WorkflowStore } from "../workflows/WorkflowStore.ts";
import { WorkbenchDispatchStore } from "./WorkbenchDispatchStore.ts";
import { GoalDatabase, GoalError, GoalPersistence } from "./WorkbenchGoalStore.ts";
import { makeRoleBinding } from "./workbenchRoleBinding.ts";
import { isSqliteBusy } from "./workbenchSqlite.ts";

type Chat = ReturnType<typeof createProjectRoleChat>;
export class WorkbenchRoleChat extends Context.Service<
  WorkbenchRoleChat,
  Pick<Chat, "roles" | "submit" | "feedback"> & { readonly awaitIdle: Effect.Effect<void> }
>()("t3/workbench/WorkbenchRoleChat") {}

const isGoalError = Schema.is(GoalError);
const isRoleChatError = Schema.is(ProjectRoleChatError);
const missingTask = (cause?: unknown) =>
  new RoleChatNotFound({
    message: "The task was not found in this project.",
    cause,
  });
const unavailable = (cause?: unknown) =>
  new RoleChatUnavailable({
    message: "The selected AI role is unavailable. Check its agent connection and model.",
    cause,
  });
const goalError = (cause: GoalError) => {
  if (cause.status === 404)
    return new RoleChatNotFound({ message: "The project was not found.", cause });
  if (cause.code === "not_executable") return unavailable(cause);
  return new RoleChatStorageFailed({ message: "Could not read project chat context.", cause });
};

const make = Effect.gen(function* () {
  const { database } = yield* GoalDatabase;
  const providers = yield* ProviderInstanceRegistry;
  const fs = yield* FileSystem.FileSystem;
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
          : new RoleChatStorageFailed({
              message: "Could not read the project organization.",
              cause,
            }),
    }),
  );
  const task = Effect.fn("WorkbenchRoleChat.task")(function* (
    projectId: string,
    anchor: ProjectChatTaskAnchor,
    kind: ProjectRoleChatInput["kind"],
  ) {
    if (anchor.taskKind === "manual") {
      const task = yield* manual.get(anchor.taskId).pipe(Effect.mapError(missingTask));
      if (task.projectId !== projectId) return yield* missingTask();
      if (kind === "feedback") return;
      const summary = `Task: ${(task.input.title ?? task.taskId).slice(0, 1_000)}\nTask status: ${task.status}`;
      if (!task.runId) return summary;
      const run = yield* workflows.runByKey(task.executorName, task.dispatchKey);
      if (run?.run_id !== task.runId || Number(run.version) !== task.executorVersion)
        return yield* new RoleChatStorageFailed({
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
      return [summary, ...attempts].join("\n");
    }
    const task = yield* Effect.try({
      try: () => goals.get(anchor.taskId),
      catch: (cause) =>
        isGoalError(cause) && cause.status === 404
          ? missingTask(cause)
          : new RoleChatStorageFailed({
              message: "Could not read the task.",
              cause,
            }),
    });
    if (task.projectId !== projectId) return yield* missingTask();
    if (kind === "feedback") return;
    return `Task: ${task.goal.slice(0, 1_000)}\nTask status: ${task.status}`;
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
    const format = 'Return a JSON object with a single "answer" string containing your reply.';
    const heading = "Recent project chat:\n";
    const basePrompt = `${instructions}\n\n${question}\n\n${format}`;
    if (basePrompt.length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS)
      return yield* new RoleChatAnswerFailed({
        message: "The question and role context exceed the provider input limit.",
      });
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
      ? [instructions, heading + context.join("\n"), question, format].join("\n\n")
      : basePrompt;
    const instanceId = ProviderInstanceId.make(model.instanceId);
    const instance = yield* providers.getInstance(instanceId);
    const answer = instance?.textGeneration.answerProjectQuestion;
    if (!answer) return yield* unavailable();
    return yield* Effect.gen(function* () {
      const cwd =
        directory ?? (yield* fs.makeTempDirectoryScoped({ prefix: "workbench-question-" }));
      return yield* answer({ cwd, prompt, modelSelection: { ...model, instanceId } });
    }).pipe(
      Effect.scoped,
      Effect.mapError(
        (cause) =>
          new RoleChatAnswerFailed({
            message: "Could not get the role's answer. Check its agent connection and model.",
            cause,
          }),
      ),
    );
  });
  const bindQuestion = Effect.fn("WorkbenchRoleChat.bindQuestion")(function* (role: OrgNode) {
    const model = yield* bind(role).pipe(Effect.mapError(goalError));
    const instance = yield* providers.getInstance(ProviderInstanceId.make(model.instanceId));
    if (!instance?.textGeneration.answerProjectQuestion) return yield* unavailable();
    const snapshot = yield* instance.snapshot.getSnapshot;
    if (
      snapshot.models.find((candidate) => candidate.slug === model.model)
        ?.supportsTextGeneration === false
    )
      return yield* unavailable();
    return model;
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
      claimQuestion: (id) => retryWrite(store.claimQuestion(id)),
      finish: (id, message) => retryWrite(store.finish(id, message)),
    },
    context: readContext,
    task,
    bind: bindQuestion,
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
  const recover = Effect.flatMap(chat.pending, (pending) =>
    Effect.forEach(pending, run, { discard: true }),
  );
  const changes = yield* settings.subscribeChanges;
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
