import { hashTelemetryId } from "@t3tools/shared/telemetryId";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS, ProviderInstanceId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { openProjectRoleChatStore } from "../../../../packages/workbench-adapters/src/sqlite/projectRoleChatStore.ts";
import {
  createProjectRoleChat,
  ProjectRoleChatError,
  RoleChatAnswerFailed,
  RoleChatNotFound,
  RoleChatRequestConflict,
  RoleChatStorageFailed,
  RoleChatUnavailable,
  type RoleQuestion,
} from "../../../../packages/workbench-core/src/projects/application/ProjectRoleChat.ts";
import type {
  ProjectChatTaskAnchor,
  ProjectRoleChatInput,
  RoleChatMessage,
  RoleChatReplyAction,
} from "../../../../packages/workbench-core/src/projects/domain/ProjectRoleChat.ts";
import type { OrgNode } from "../../../../packages/workbench-core/src/teams/organization/Organization.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkflowStore from "../workflows/WorkflowStore.ts";
import * as WorkbenchDispatchStore from "./WorkbenchDispatchStore.ts";
import * as WorkbenchGoalStore from "./WorkbenchGoalStore.ts";
import * as WorkbenchGoals from "./WorkbenchGoals.ts";
import { makeRoleBinding } from "./workbenchRoleBinding.ts";
import { makeRoleMemoryWorker } from "./workbenchRoleMemoryWorker.ts";
import { isSqliteBusy } from "./workbenchSqlite.ts";

type Chat = ReturnType<typeof createProjectRoleChat>;
export class WorkbenchRoleChat extends Context.Service<
  WorkbenchRoleChat,
  Pick<Chat, "roles" | "submit" | "feedback"> & { readonly awaitIdle: Effect.Effect<void> }
>()("t3/workbench/WorkbenchRoleChat") {}

const isGoalError = Schema.is(WorkbenchGoalStore.GoalError);
const isRoleChatError = Schema.is(ProjectRoleChatError);

/** The exact confirmation commands a preview card accepts; anything else stays ordinary discussion. */
const startCommands = new Set(["按这一版启动", "确认启动", "start this version"]);

/** Only a reply to an exact current preview card anchors a start; other replies stay discussion. */
const parsePreviewCard = (
  replyTo: string,
): { taskId: string; planVersionId: string } | undefined => {
  try {
    const parsed: unknown = JSON.parse(replyTo);
    if (
      !Array.isArray(parsed) ||
      parsed.length !== 3 ||
      typeof parsed[0] !== "string" ||
      parsed[1] !== "conversation" ||
      typeof parsed[2] !== "string"
    )
      return undefined;
    const id = parsed[2];
    return id.startsWith("preview/")
      ? { taskId: parsed[0], planVersionId: id.slice("preview/".length) }
      : undefined;
  } catch {
    return undefined;
  }
};

const workbenchDraftActions = [
  "工作台约定：回复必须是 JSON 对象，包含 answer 字符串，可选 action 对象。",
  '用户要求修改当前任务草稿的约束时，才加 action：{"kind":"draft","goal":"…","audience":"…","materialScope":"…","deliverable":"…","acceptance":"…"}，只提交用户明确要求修改的字段；工作台会更新同一草稿，确认拆分预览前不会派发任何岗位。',
  "其他情况不加 action，也不会启动任何执行。",
].join("\n");
const workbenchRouterActions = [
  "工作台约定：回复必须是 JSON 对象，包含 answer 字符串，可选 action 对象。",
  '只有当用户明确提出新的正式委托（有明确目标和交付）时，才加 action：{"kind":"draft","goal":"…","deliverable":"…","acceptance":"…"}，工作台会建立任务草稿；确认拆分预览前不会派发任何岗位。',
  '当用户要求调整多个现有任务的步骤时，才加 action：{"kind":"suggestions","items":[{"taskId":"…","stepId":"…","target":"…","source":"…"}]}，逐任务列出目标与待核查来源，来源不明写“待核查”；每项由用户单独确认后才会执行。',
  "探索性讨论、进度问答不加 action，也不会启动任何执行。",
].join("\n");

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
const goalError = (
  cause: WorkbenchGoalStore.GoalError,
  context: { operation: "context"; projectId: string } | { operation: "bind"; roleId: string },
) => {
  if (cause.status === 404)
    return new RoleChatNotFound({ message: "The project was not found.", cause });
  if (cause.code === "not_executable") return unavailable(cause);
  return new RoleChatStorageFailed({
    message: "Could not read project chat context.",
    ...context,
    cause,
  });
};

const make = Effect.gen(function* () {
  const { database, roleMemoryEvents } = yield* WorkbenchGoalStore.GoalDatabase;
  const providers = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const fs = yield* FileSystem.FileSystem;
  const manual = yield* WorkbenchDispatchStore.WorkbenchDispatchStore;
  const workflows = yield* WorkflowStore.WorkflowStore;
  const settings = yield* ServerSettings.ServerSettingsService;
  const goalsService = yield* WorkbenchGoals.WorkbenchGoals;
  const { resolve } = yield* makeRoleBinding;
  const { store: goals } = yield* WorkbenchGoalStore.GoalPersistence;
  const context = (projectId: string) => {
    try {
      return goals.context(projectId);
    } catch (error) {
      if (isGoalError(error) && ["project_unbound", "organization_missing"].includes(error.code))
        return undefined;
      if (isGoalError(error)) throw goalError(error, { operation: "context", projectId });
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
              operation: "context",
              projectId,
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
        return yield* new RoleChatStorageFailed({
          message: "Could not read the task's recorded attempts.",
          operation: "manualAttempts",
          projectId,
          taskId: anchor.taskId,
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
          : new RoleChatStorageFailed({
              message: "Could not read the task.",
              operation: "task",
              projectId,
              taskId: anchor.taskId,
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
    router: routerRole,
    draftAnchor,
  }: RoleQuestion) {
    // Only the organization's configured root role (Router) may propose actions; other roles
    // answer questions even if their output carries an action payload.
    let draftTarget: string | undefined;
    if (draftAnchor) {
      const anchored = yield* goalsService.get(message.projectId, draftAnchor).pipe(Effect.option);
      if (anchored._tag === "Some" && anchored.value.status === "draft") draftTarget = draftAnchor;
    }
    const router =
      (message.taskId === undefined && routerRole === true) || draftTarget !== undefined;
    const instructions = [
      rolePrompt,
      `Answer the user's project chat question as ${message.roleName}. Reply in the user's language. Only answer the question. Do not start work, change plans or files, or record decisions.`,
      ...(router ? [draftTarget ? workbenchDraftActions : workbenchRouterActions] : []),
      taskContext,
    ]
      .filter(Boolean)
      .join("\n\n");
    const question = `Question: ${message.text}`;
    const format = router
      ? 'Return a JSON object with an "answer" string and, only when the workbench rules above apply, an optional "action" object.'
      : 'Return a JSON object with a single "answer" string containing your reply.';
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
    const outcome = yield* Effect.gen(function* () {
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
    if (!router) return { text: outcome.answer };
    return yield* applyRouterAction(message, outcome, draftTarget);
  });

  const applyRouterAction = Effect.fn("WorkbenchRoleChat.routerAction")(function* (
    message: RoleChatMessage,
    outcome: { answer: string; action?: unknown },
    forcedTaskId?: string,
  ) {
    const action = forcedTaskId
      ? // A draft-anchored reply may only update its anchored draft.
        outcome.action &&
        typeof outcome.action === "object" &&
        (outcome.action as { kind?: unknown }).kind === "draft"
        ? { ...(outcome.action as object), taskId: forcedTaskId }
        : undefined
      : outcome.action;
    if (!action || typeof action !== "object") return { text: outcome.answer };
    const kind = (action as { kind?: unknown }).kind;
    if (kind === "draft") {
      const draft = action as {
        taskId?: unknown;
        goal?: unknown;
        audience?: unknown;
        materialScope?: unknown;
        deliverable?: unknown;
        acceptance?: unknown;
      };
      const field = (value: unknown) =>
        typeof value === "string" && value.trim() ? value : undefined;
      const followUpTaskId =
        typeof draft.taskId === "string" && draft.taskId.trim() ? draft.taskId : undefined;
      if (followUpTaskId) {
        // A follow-up updates the existing draft in place: overlay only the constraints the
        // user changed onto the persisted draft and reuse the same updateDraft use case.
        const current = yield* goalsService
          .get(message.projectId, followUpTaskId)
          .pipe(Effect.result);
        if (current._tag === "Failure" || !current.success.draft)
          return {
            text: `${outcome.answer}\n\n任务草稿未能更新：${
              current._tag === "Failure" ? current.failure.message : "该任务不是草稿。"
            }`,
            taskId: followUpTaskId,
          };
        const existing = current.success.draft;
        const updated = yield* goalsService
          .updateDraft(
            message.projectId,
            followUpTaskId,
            {
              goal: field(draft.goal) ?? existing.goal,
              audience: field(draft.audience) ?? existing.audience,
              materialScope: field(draft.materialScope) ?? existing.materialScope,
              deliverable: field(draft.deliverable) ?? existing.deliverable,
              acceptance: field(draft.acceptance) ?? existing.acceptance,
              materialIds: existing.materialIds,
            },
            { allowMaterials: false },
          )
          .pipe(Effect.result);
        if (updated._tag === "Failure")
          return {
            text: `${outcome.answer}\n\n任务草稿未能更新：${updated.failure.message}`,
            taskId: followUpTaskId,
          };
        return {
          text: `${outcome.answer}\n\n已更新任务草稿。继续讨论可继续修改；确认拆分预览前不会派发任何岗位。`,
          taskId: followUpTaskId,
          action: { kind: "draft" } satisfies RoleChatReplyAction,
        };
      }
      if (typeof draft.goal !== "string") return { text: outcome.answer };
      const created = yield* goalsService
        .createDraft(
          message.projectId,
          message.actorId,
          {
            requestId: `${message.id}/draft`,
            goal: draft.goal,
            ...(field(draft.audience) && { audience: field(draft.audience) }),
            ...(field(draft.materialScope) && { materialScope: field(draft.materialScope) }),
            ...(field(draft.deliverable) && { deliverable: field(draft.deliverable) }),
            ...(field(draft.acceptance) && { acceptance: field(draft.acceptance) }),
          },
          { allowMaterials: false },
        )
        .pipe(Effect.result);
      if (created._tag === "Failure")
        return {
          text: `${outcome.answer}\n\n任务草稿未能建立：${created.failure.message}`,
        };
      return {
        text: `${outcome.answer}\n\n已建立任务草稿。继续讨论会更新草稿；确认拆分预览前不会派发任何岗位。`,
        taskId: created.success.taskId,
        action: { kind: "draft" } satisfies RoleChatReplyAction,
      };
    }
    if (kind === "suggestions" && Array.isArray((action as { items?: unknown }).items)) {
      const items = (action as { items: unknown[] }).items.flatMap((item) => {
        if (!item || typeof item !== "object") return [];
        const entry = item as {
          taskId?: unknown;
          stepId?: unknown;
          target?: unknown;
          source?: unknown;
        };
        if (
          typeof entry.taskId !== "string" ||
          typeof entry.target !== "string" ||
          !entry.target.trim()
        )
          return [];
        return [
          {
            taskId: entry.taskId,
            target: entry.target,
            ...(typeof entry.stepId === "string" && { stepId: entry.stepId }),
            ...(typeof entry.source === "string" && { source: entry.source }),
          },
        ];
      });
      if (items.length)
        return {
          text: outcome.answer,
          action: { kind: "suggestions", items } satisfies RoleChatReplyAction,
        };
    }
    return { text: outcome.answer };
  });
  const bindQuestion = Effect.fn("WorkbenchRoleChat.bindQuestion")(function* (role: OrgNode) {
    const model = yield* resolve(role).pipe(
      Effect.mapError((cause) => goalError(cause, { operation: "bind", roleId: role.id })),
    );
    const instance = yield* providers.getInstance(ProviderInstanceId.make(model.instanceId));
    if (!instance?.textGeneration.answerProjectQuestion) return yield* unavailable();
    if (
      role.tokenLimit !== null ||
      (role.tools !== null &&
        (role.tools.length > 0 || !instance.textGeneration.supportsToolFreeRoleOperations))
    )
      return yield* unavailable();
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
  const chatMessageId = (projectId: string, requestId: string) =>
    `workbench-role-chat/${hashTelemetryId(JSON.stringify([projectId, requestId]))}`;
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
    messageId: chatMessageId,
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
  const learning = yield* makeRoleMemoryWorker({ bind: resolve, context });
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
  const confirmCardStart = Effect.fn("WorkbenchRoleChat.confirmCardStart")(function* (
    projectId: string,
    actorId: string,
    input: Extract<ProjectRoleChatInput, { kind: "question" }>,
    card: { taskId: string; planVersionId: string },
  ) {
    const context = yield* readContext(projectId);
    const role = context?.organization.nodes.find(
      (node) => node.id === input.roleId && node.type === "role" && node.assignee?.kind === "agent",
    );
    // Only the current root role (Router) may confirm a card; other roles stay ask/answer.
    if (!context || !role || context.organization.rootNodeId !== role.id)
      return yield* chat.submit(projectId, actorId, input);
    const id = chatMessageId(projectId, input.requestId);
    const previous = yield* chat.receipt(projectId, input.requestId);
    if (previous) {
      if (
        previous.actorId !== actorId ||
        previous.input.kind !== input.kind ||
        previous.input.roleId !== input.roleId ||
        previous.input.text !== input.text ||
        previous.input.replyTo !== input.replyTo
      )
        return yield* new RoleChatRequestConflict({
          message: "This request ID already belongs to another chat message.",
        });
      // Fall through: the same start command and reply recording are both idempotent,
      // so a crash before the reply was written finishes on this replay.
    }
    const message: RoleChatMessage = {
      id,
      projectId,
      actorId,
      roleId: role.id,
      roleName: role.name,
      text: input.text,
      kind: "role_question",
      taskId: card.taskId,
    };
    yield* retryWrite(
      chat.accept({
        receipt: { actorId, input, messageId: id },
        message,
        teamId: context.teamId,
        revision: context.revision,
      }),
    );
    const confirmed = yield* goalsService
      .start(projectId, card.taskId, actorId, {
        requestId: `${input.requestId}/start`,
        planVersionId: card.planVersionId,
      })
      .pipe(Effect.result);
    const action: RoleChatReplyAction = {
      kind: "start",
      planVersionId: card.planVersionId,
    };
    yield* retryWrite(
      chat.record(
        confirmed._tag === "Success"
          ? {
              ...message,
              id: `${id}/answer`,
              questionId: id,
              actorId: role.id,
              kind: "role_reply",
              text: "已确认启动。任务在等待调度后将按这一版派发。",
              taskId: card.taskId,
              action,
            }
          : {
              ...message,
              id: `${id}/answer`,
              questionId: id,
              actorId: "workbench",
              kind: "role_failed",
              text: `${confirmed.failure.message}${
                confirmed.failure.currentPlanVersionId
                  ? ` 当前预览版本是 ${confirmed.failure.currentPlanVersionId}，请回复最新的预览卡。`
                  : ""
              }`,
            },
      ),
    );
    return { actorId, input, messageId: id };
  });
  const submit = Effect.fn("WorkbenchRoleChat.submit")(function* (
    projectId: string,
    actorId: string,
    input: ProjectRoleChatInput,
  ) {
    if (
      input.kind === "question" &&
      input.replyTo &&
      startCommands.has(input.text.trim().toLowerCase())
    ) {
      const card = parsePreviewCard(input.replyTo);
      if (card) return yield* confirmCardStart(projectId, actorId, input, card);
    }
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
