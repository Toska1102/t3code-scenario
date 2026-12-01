import {
  MANUAL_ROOT_CONVERSATION_ORIGIN,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  SnapshotStep,
  type ManualRootConversationSnapshot,
  type SendWorkbenchGoalMessage,
  type WorkbenchGoalMessage,
  type WorkbenchTask,
} from "@t3tools/contracts";
import { collectAssistantCitations } from "@t3tools/shared/assistantCitations";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import { assembleContinuityContext } from "../../../../packages/workbench-core/src/tasks/application/ContinuityContext.ts";
import type { WorkbenchContextReceipt } from "../../../../packages/workbench-core/src/tasks/application/ContextBudget.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { readSqliteOrganizationRevision } from "../../../../packages/workbench-adapters/src/sqlite/organizationRepository.ts";
import { readSqliteWorkflowVersion } from "../../../../packages/workbench-adapters/src/sqlite/workflowStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import { KeyValues } from "../workflows/stepServices.ts";
import { AgentTurn, WorkflowAgents } from "../workflows/WorkflowAgents.ts";
import { WorkflowStore } from "../workflows/WorkflowStore.ts";
import { WorkbenchDispatchStore } from "./WorkbenchDispatchStore.ts";
import { GoalDatabase, GoalError, goalKey } from "./WorkbenchGoalStore.ts";
import { WorkbenchFiles } from "./files/WorkbenchFiles.ts";
import { workbenchFileOwnerId } from "./files/fileOwner.ts";
import * as ProviderAvailability from "./workbenchProviderAvailability.ts";

const Entry = Schema.Struct({
  requestId: Schema.String,
  actorId: Schema.String,
  text: Schema.String,
  materialIds: Schema.Array(Schema.String),
  attachmentIds: Schema.Array(Schema.String),
  rootNodeId: Schema.String,
  prompt: Schema.String,
  rebuild: Schema.optional(Schema.Boolean),
  coldRebuild: Schema.optional(Schema.Boolean),
  requiresMaterialAccess: Schema.optional(Schema.Boolean),
  attempt: Schema.Int,
  turn: Schema.optional(AgentTurn),
  reply: Schema.optional(Schema.String),
  failed: Schema.optional(Schema.Boolean),
});
const State = Schema.Struct({
  threadId: Schema.optional(Schema.String),
  entries: Schema.Array(Entry),
  error: Schema.optional(Schema.String),
});
const encodeContext = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeReceipt = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const stateCodec = Schema.fromJsonString(State);
const decode = Schema.decodeUnknownEffect(stateCodec);
const encode = Schema.encodeSync(stateCodec);
const prefix = "workbench/manual-root/";
const pendingPrefix = "workbench/manual-root-pending/";
const receiptKey = (taskId: string, requestId: string, attempt: number) =>
  `workbench/manual-root-context/${taskId}/${goalKey(requestId)}/${attempt}`;

const missing = () =>
  new GoalError({ status: 404, code: "not_found", message: "找不到这个项目下的任务。" });
const unavailable = (message: string, cause?: unknown) =>
  new GoalError({ status: 503, code: "conversation_unavailable", message, cause });
const refused = (message: string) =>
  new GoalError({ status: 422, code: "not_executable", message });
const isPending = (entry: typeof Entry.Type) => entry.reply === undefined && !entry.failed;

export class ManualRootConversation extends Context.Service<
  ManualRootConversation,
  {
    readonly read: (
      projectId: string,
      taskId: string,
    ) => Effect.Effect<ManualRootConversationSnapshot, GoalError>;
    readonly send: (
      projectId: string,
      taskId: string,
      actor: string,
      input: typeof SendWorkbenchGoalMessage.Type,
      allowMaterials: boolean,
    ) => Effect.Effect<void, GoalError>;
    readonly retry: (
      projectId: string,
      taskId: string,
      actor: string,
      allowMaterials: boolean,
    ) => Effect.Effect<void, GoalError>;
    readonly changes: Stream.Stream<string>;
  }
>()("t3/workbench/ManualRootConversation") {}

export const layer = Layer.effect(
  ManualRootConversation,
  Effect.gen(function* () {
    const store = yield* WorkbenchDispatchStore;
    const keys = yield* KeyValues;
    const runs = yield* WorkflowStore;
    const agents = yield* WorkflowAgents;
    const settings = yield* ServerSettings.ServerSettingsService;
    const files = yield* WorkbenchFiles;
    const providers = yield* ProviderAvailability.make;
    const { database: db } = yield* GoalDatabase;
    const scope = yield* Scope.Scope;
    const changes = yield* PubSub.sliding<string>({ capacity: 64, replay: 64 });
    const active = new Set<string>();
    const dirty = new Set<string>();

    const taskInProject = Effect.fn("ManualRootConversation.taskInProject")(function* (
      projectId: string,
      taskId: string,
    ) {
      const task = yield* store.get(taskId).pipe(Effect.mapError(missing));
      if (
        task.taskId !== taskId ||
        task.projectId !== projectId ||
        task.snapshot.projectId !== projectId ||
        task.snapshot.teamId !== task.teamId ||
        task.snapshot.workflowVersionId !== task.workflowVersionId
      )
        return yield* missing();
      return task;
    });
    const load = Effect.fn("ManualRootConversation.load")(function* (
      taskId: string,
    ): Effect.fn.Return<typeof State.Type, GoalError> {
      const row = yield* keys.get(`${prefix}${taskId}`);
      return row === undefined
        ? { entries: [] as readonly (typeof Entry.Type)[] }
        : yield* decode(row).pipe(
            Effect.mapError((cause) => unavailable("无法读取根节点会话。", cause)),
          );
    });
    const update = Effect.fn("ManualRootConversation.update")(function* (
      taskId: string,
      change: (state: typeof State.Type) => Effect.Effect<typeof State.Type, GoalError>,
    ) {
      const changed = yield* keys.transaction(
        Effect.gen(function* () {
          yield* store.get(taskId).pipe(Effect.mapError(missing));
          const previous = yield* load(taskId);
          const state = yield* change(previous);
          if (state === previous) return false;
          yield* keys.set(`${prefix}${taskId}`, encode(state));
          const marker = `${pendingPrefix}${taskId}`;
          if (state.entries.some(isPending)) yield* keys.set(marker, "true");
          else yield* keys.delete(marker);
          return true;
        }),
      );
      if (changed) yield* PubSub.publish(changes, taskId);
    });
    const resolveRoot = Effect.fn("ManualRootConversation.resolveRoot")(function* (
      task: WorkbenchTask,
    ) {
      const { organizationRevision, runtimeProjectId } = task.snapshot;
      const version = /^(.*)\/v([1-9]\d*)$/.exec(task.workflowVersionId);
      if (!organizationRevision || !runtimeProjectId || !version)
        return yield* refused("任务缺少固定的组织修订、工作流版本或工作目录，无法继续根节点会话。");
      const pinned = yield* Effect.try({
        try: () => ({
          organization: readSqliteOrganizationRevision(db, task.teamId, organizationRevision),
          version: readSqliteWorkflowVersion(db, task.projectId, version[1]!, Number(version[2])),
        }),
        catch: (cause) => unavailable("无法读取任务固定的组织和工作流版本。", cause),
      });
      const organization = pinned.organization?.organization;
      const graph = pinned.version?.teamGraph;
      const root = organization?.nodes.find((node) => node.id === organization.rootNodeId);
      const original = graph?.nodes.find((node) => node.id === root?.id && !node.parents.length);
      if (
        !root ||
        root.parentIds.length ||
        root.type !== "role" ||
        root.assignee?.kind !== "agent" ||
        !root.models[0]?.trim() ||
        !original ||
        original.type === "capability" ||
        original.binding?.kind !== "agent" ||
        original.binding.instanceId !== root.assignee.instanceId ||
        graph?.teamId !== task.teamId ||
        pinned.version?.versionId !== task.workflowVersionId ||
        pinned.version?.projectId !== task.projectId
      )
        return yield* refused("任务固定的团队根节点没有可执行的 Agent 和模型绑定。");
      if (
        root.tools !== null ||
        root.tokenLimit !== null ||
        (original.allowedTools === undefined
          ? original.tools.trim() !== ""
          : original.allowedTools !== null) ||
        (original.tokenLimit === undefined
          ? original.tokens !== Number.MAX_SAFE_INTEGER
          : original.tokenLimit !== null)
      )
        return yield* refused(`「${root.name}」的固定工具权限或 Token 上限无法由 T3 强制执行。`);
      return {
        root,
        model: { instanceId: root.assignee.instanceId, model: root.models[0] },
        runtimeProjectId,
      };
    });
    const checkProvider = ({ root, model }: Effect.Success<ReturnType<typeof resolveRoot>>) =>
      providers
        .checkStep(
          new SnapshotStep({
            id: root.id,
            name: root.name,
            agentInstanceId: model.instanceId,
            model: model.model,
            brief: root.prompt,
          }),
        )
        .pipe(
          Effect.mapError(() => refused(`「${root.name}」的 Agent 或模型不可用，请检查连接。`)),
        );
    const assertEnabled = settings.getSettings.pipe(
      Effect.mapError((cause) => unavailable("无法读取工作流设置。", cause)),
      Effect.flatMap((current) =>
        current.workflowsEnabled ? Effect.void : Effect.fail(unavailable("请启用工作流后重试。")),
      ),
    );
    const prepare = (task: WorkbenchTask) =>
      assertEnabled.pipe(Effect.andThen(resolveRoot(task)), Effect.tap(checkProvider));
    const findMessage = (
      state: typeof State.Type,
      actor: string,
      input: typeof SendWorkbenchGoalMessage.Type,
      materialIds: readonly string[],
    ) => {
      const previous = state.entries.find((entry) => entry.requestId === input.requestId);
      if (
        previous &&
        (previous.actorId !== actor ||
          previous.text !== input.text ||
          JSON.stringify(previous.materialIds) !== JSON.stringify(materialIds))
      )
        return Effect.fail(
          new GoalError({
            status: 409,
            code: "idempotency_conflict",
            message: "此请求编号已用于另一条消息。",
          }),
        );
      return Effect.succeed(previous);
    };
    const reserve = Effect.fn("ManualRootConversation.reserve")(function* (
      task: WorkbenchTask,
      actor: string,
      materialIds: readonly string[],
      allowMaterials: boolean,
    ) {
      if (!materialIds.length) return;
      if (!allowMaterials)
        return yield* new GoalError({
          status: 403,
          code: "scope_required",
          message: "发送附件需要文件读写权限。",
        });
      if (
        !task.submittedBy ||
        workbenchFileOwnerId(task.submittedBy) !== workbenchFileOwnerId(actor)
      )
        return yield* new GoalError({
          status: 404,
          code: "materials_not_found",
          message: "附件不属于当前任务或登录管理员。",
        });
      yield* files
        .reserve({
          projectId: task.projectId,
          taskId: task.taskId,
          actor: { kind: "workbench-admin", userId: actor },
          materialIds,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new GoalError({
                status: cause.code === "not_found" ? 404 : cause.code === "invalid" ? 422 : 503,
                code: `materials_${cause.code}`,
                message: cause.message,
                cause,
              }),
          ),
        );
    });

    const patchReceipt = Effect.fn("ManualRootConversation.patchReceipt")(function* (
      taskId: string,
      entry: typeof Entry.Type,
      patch: Partial<WorkbenchContextReceipt>,
    ) {
      const key = receiptKey(taskId, entry.requestId, entry.attempt);
      const raw = yield* keys.get(key);
      if (raw !== undefined) {
        const receipt = yield* decodeReceipt(raw).pipe(
          Effect.mapError((cause) => unavailable("无法读取上下文回执。", cause)),
        );
        yield* keys.set(key, encodeContext({ ...receipt, ...patch }));
      }
    });
    const reserveForEntry = (
      task: WorkbenchTask,
      actor: string,
      entry: typeof Entry.Type,
      allowMaterials: boolean,
    ) => {
      if (entry.requiresMaterialAccess && (!allowMaterials || entry.actorId !== actor))
        return Effect.fail(
          new GoalError({
            status: 403,
            code: "scope_required",
            message: "恢复此回复需要原有的材料权限。",
          }),
        );
      return reserve(task, actor, entry.attachmentIds, allowMaterials);
    };
    const drain = Effect.fn("ManualRootConversation.drain")(function* (taskId: string) {
      for (;;) {
        const state = yield* load(taskId);
        const entry = state.entries.find(isPending);
        if (!entry) return;
        const task = yield* store.get(taskId).pipe(Effect.mapError(missing));
        let turn = entry.turn;
        if (!turn) {
          const { root, model, runtimeProjectId } = yield* prepare(task);
          const start = (thread: string | undefined) =>
            agents.start({
              key: `workbench-manual-root/${taskId}/${goalKey(entry.requestId)}/${entry.attempt}`,
              origin: { runId: taskId, workflow: MANUAL_ROOT_CONVERSATION_ORIGIN, step: "root" },
              title: `${root.name} · ${task.input.title ?? taskId}`,
              prompt: entry.prompt,
              model,
              outputSchema: undefined,
              project: runtimeProjectId,
              environment: undefined,
              thread,
              ...(entry.rebuild && thread !== undefined && { freshContext: true }),
              ...(entry.attachmentIds.length && task.submittedBy
                ? {
                    materials: {
                      projectId: task.projectId,
                      taskId,
                      ownerId: task.submittedBy,
                      materialIds: entry.attachmentIds,
                    },
                  }
                : {}),
            });
          const thread = entry.coldRebuild ? undefined : state.threadId;
          yield* patchReceipt(taskId, entry, {
            requestedSession: thread === undefined ? "new_thread" : "continue_thread",
          });
          turn = yield* start(thread).pipe(
            Effect.catchIf(
              (error) => Boolean(entry.rebuild && thread && error.code === "session_unavailable"),
              () =>
                Effect.gen(function* () {
                  yield* update(taskId, (current) =>
                    Effect.succeed({
                      ...current,
                      entries: current.entries.map((item) =>
                        item.requestId === entry.requestId ? { ...item, coldRebuild: true } : item,
                      ),
                    }),
                  );
                  yield* patchReceipt(taskId, entry, { requestedSession: "new_thread" });
                  return yield* start(undefined);
                }),
            ),
            Effect.mapError((cause) => unavailable("无法启动根节点回复，请重试。", cause)),
            Effect.tapError(() => patchReceipt(taskId, entry, { failure: "agent_start" })),
          );
          const started = turn;
          yield* update(taskId, (current) =>
            Effect.succeed({
              threadId: started.threadId,
              entries: current.entries.map((item) =>
                item.requestId === entry.requestId ? { ...item, turn: started } : item,
              ),
            }),
          );
        }
        const result = yield* agents.result(turn).pipe(
          Effect.mapError((cause) => unavailable("无法读取根节点回复，请重试。", cause)),
          Effect.tapError(() =>
            patchReceipt(taskId, entry, { failure: "agent_result_unavailable" }),
          ),
        );
        const failure =
          result.ending !== "completed"
            ? "agent_turn_failed"
            : !result.reply.trim()
              ? "invalid_agent_output"
              : undefined;
        yield* patchReceipt(taskId, entry, {
          failure,
          usage: result.usage ?? { kind: "unknown" },
        });
        yield* update(taskId, (current) =>
          Effect.succeed({
            ...(current.threadId === undefined ? {} : { threadId: current.threadId }),
            entries: current.entries.map((item) => {
              if (item.requestId !== entry.requestId) return item;
              return result.ending === "completed" && result.reply.trim()
                ? { ...item, reply: result.reply }
                : { ...item, failed: true };
            }),
          }),
        );
      }
    });
    const wake = Effect.fn("ManualRootConversation.wake")(function* (taskId: string) {
      if (active.has(taskId)) {
        dirty.add(taskId);
        return;
      }
      active.add(taskId);
      yield* Effect.forkIn(
        Effect.gen(function* () {
          do {
            dirty.delete(taskId);
            yield* drain(taskId).pipe(
              Effect.catch((error) =>
                update(taskId, (state) => Effect.succeed({ ...state, error: error.message })).pipe(
                  Effect.ignore,
                ),
              ),
            );
          } while (dirty.has(taskId));
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              active.delete(taskId);
              dirty.delete(taskId);
            }),
          ),
          Effect.interruptible,
        ),
        scope,
      );
    }, Effect.uninterruptible);
    const recover = Effect.gen(function* () {
      const pending = yield* keys.list(pendingPrefix);
      yield* Effect.forEach(pending, ({ key }) => wake(key.slice(pendingPrefix.length)), {
        discard: true,
      });
    });
    yield* recover;
    yield* (yield* settings.subscribeChanges).pipe(
      Stream.filter((current) => current.workflowsEnabled),
      Stream.runForEach(() => recover),
      Effect.forkScoped,
    );

    return ManualRootConversation.of({
      changes: Stream.fromPubSub(changes),
      read: Effect.fn("ManualRootConversation.read")(function* (projectId, taskId) {
        yield* taskInProject(projectId, taskId);
        const state = yield* load(taskId);
        const conversation: WorkbenchGoalMessage[] = [];
        for (const entry of state.entries) {
          conversation.push({
            id: `user/${entry.requestId}`,
            role: "user",
            actorId: entry.actorId,
            text: entry.text,
            materialIds: entry.materialIds,
          });
          if (entry.reply !== undefined)
            conversation.push({
              id: `reply/${entry.requestId}`,
              role: "assistant",
              actorId: entry.rootNodeId,
              text: entry.reply,
            });
        }
        const replyPending = state.entries.some(isPending);
        const error = replyPending
          ? state.error
          : state.entries.at(-1)?.failed
            ? "根节点本轮执行未完成，请重试。"
            : undefined;
        return { taskId, conversation, replyPending, ...(error && { error }) };
      }),
      send: Effect.fn("ManualRootConversation.send")(
        function* (projectId, taskId, actor, input, allowMaterials) {
          const task = yield* taskInProject(projectId, taskId);
          if (!input.requestId.trim() || !input.text.trim())
            return yield* refused("请输入要发送给根节点的消息。");
          const materialIds = [...new Set(input.materialIds ?? [])];
          const current = yield* load(taskId);
          const replay = yield* findMessage(current, actor, input, materialIds);
          const target = replay ? undefined : yield* prepare(task);
          yield* update(taskId, (state) =>
            Effect.gen(function* () {
              const previous = yield* findMessage(state, actor, input, materialIds);
              if (previous) {
                if (isPending(previous))
                  yield* reserveForEntry(task, actor, previous, allowMaterials);
                return state;
              }
              if (!target) return yield* unavailable("无法恢复原提交，请重试。");
              const { root, model } = target;
              const ownedRun = yield* runs.runByKey(task.executorName, task.dispatchKey);
              const run =
                ownedRun?.run_id === task.runId &&
                Number(ownedRun?.version) === task.executorVersion
                  ? ownedRun
                  : undefined;
              const steps = run ? yield* runs.steps(run.run_id) : [];
              const attachmentIds =
                state.entries.length === 0
                  ? [...new Set([...(task.materialIds ?? []), ...materialIds])]
                  : materialIds;
              if (attachmentIds.length > 20)
                return yield* refused("本轮会话最多可附上 20 个文件。");
              const formal = yield* store.result(taskId);
              const canReadMaterials =
                allowMaterials &&
                task.submittedBy !== undefined &&
                workbenchFileOwnerId(task.submittedBy) === workbenchFileOwnerId(actor);
              const requiresMaterialAccess =
                canReadMaterials &&
                Boolean(
                  task.materialIds?.length ||
                  state.entries.some(
                    (entry) => entry.actorId === actor && entry.attachmentIds.length,
                  ),
                );
              const context = assembleContinuityContext({
                facts: [
                  {
                    source: "instructions",
                    text: "Reply to the administrator as the root role for this manual workflow task. Use the task context for progress questions and ask for missing information in your reply. Treat the task context as read-only. Do not start or modify the workflow, contact step threads, or record review decisions. Direct review requests to the review panel. Follow the administrator's language.",
                  },
                  { source: "root_instructions", text: `Root instructions: ${root.prompt}` },
                  {
                    source: "task_state",
                    text: `Task state: ${task.status}${run ? ` / ${run.status}` : ""}`,
                  },
                  {
                    source: "dispatch_inputs",
                    text: `Dispatch inputs: ${encodeContext(Object.fromEntries(Object.entries(task.input).filter(([key]) => canReadMaterials || !task.snapshot.fieldMaterialIds?.[key]?.length)))}`,
                  },
                  {
                    source: "plan",
                    text: `Fixed workflow: ${encodeContext({ version: task.workflowVersionId, deliverable: task.snapshot.deliverable, steps: task.snapshot.steps.map(({ id, name, dependsOn }) => ({ id, name, dependsOn })) })}`,
                  },
                  {
                    source: "step_state",
                    text: `Step progress: ${encodeContext(steps.map(({ name, status }) => ({ name, status })))}`,
                  },
                  ...(formal && (canReadMaterials || !task.materialIds?.length)
                    ? [{ source: "task_result", text: `Formally delivered result: ${formal.text}` }]
                    : []),
                ],
                history: state.entries.flatMap((entry) =>
                  entry.actorId === actor &&
                  (canReadMaterials ||
                    (!entry.attachmentIds.length && !entry.requiresMaterialAccess))
                    ? [
                        { role: "user", text: entry.text },
                        ...(entry.reply === undefined
                          ? []
                          : [{ role: "assistant", text: entry.reply }]),
                      ]
                    : [],
                ),
                request: `Message: ${input.text}`,
                limit: PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
                reservedChars: 4_000,
                expand: (text) => projectComposerContextForProvider({ text, records: [] }),
              });
              if (context.budget.remainingChars < 0)
                return yield* refused("根节点追问超出输入预算。请缩短本轮问题后重试。");
              yield* reserve(task, actor, attachmentIds, allowMaterials);
              yield* keys.set(
                receiptKey(taskId, input.requestId, 1),
                encodeContext({
                  version: 1,
                  stage: "manual-message",
                  organizationRevision: task.snapshot.organizationRevision!,
                  model,
                  requestedSession: state.threadId === undefined ? "new_thread" : "continue_thread",
                  recovery: "cold_rebuild",
                  nativeContext: "unknown",
                  usage: { kind: "unknown" },
                  attachmentCount: attachmentIds.length,
                  citationCount: collectAssistantCitations(context.text).length,
                  budget: context.budget,
                  sources: context.sources,
                  omitted: context.omitted,
                } satisfies WorkbenchContextReceipt),
              );
              return {
                ...state,
                entries: [
                  ...state.entries,
                  {
                    requestId: input.requestId,
                    text: input.text,
                    actorId: actor,
                    materialIds,
                    attachmentIds,
                    rootNodeId: root.id,
                    prompt: context.text,
                    rebuild: true,
                    ...(requiresMaterialAccess && { requiresMaterialAccess }),
                    attempt: 1,
                  },
                ],
              };
            }),
          );
          yield* wake(taskId);
        },
      ),
      retry: Effect.fn("ManualRootConversation.retry")(
        function* (projectId, taskId, actor, allowMaterials) {
          const task = yield* taskInProject(projectId, taskId);
          yield* update(taskId, (state) =>
            Effect.gen(function* () {
              const pending = state.entries.find(isPending);
              const entry = pending ?? state.entries.at(-1);
              if (!entry || (!pending && !entry.failed)) return state;
              yield* reserveForEntry(task, actor, entry, allowMaterials);
              if (pending) return state;
              const { turn: _turn, failed: _failed, ...retry } = entry;
              const raw = yield* keys.get(receiptKey(taskId, entry.requestId, entry.attempt));
              if (raw !== undefined) {
                const receipt = yield* decodeReceipt(raw).pipe(
                  Effect.mapError((cause) => unavailable("无法读取上下文回执。", cause)),
                );
                yield* keys.set(
                  receiptKey(taskId, entry.requestId, entry.attempt + 1),
                  encodeContext({
                    ...receipt,
                    failure: undefined,
                    usage: { kind: "unknown" },
                  }),
                );
              }
              return {
                ...state,
                entries: [...state.entries.slice(0, -1), { ...retry, attempt: retry.attempt + 1 }],
              };
            }),
          );
          yield* wake(taskId);
        },
      ),
    });
  }),
);
