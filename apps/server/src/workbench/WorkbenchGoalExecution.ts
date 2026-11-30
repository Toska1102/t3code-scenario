import { workbenchFileOwnerId } from "./files/fileOwner.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import {
  ProviderInstanceId,
  WorkbenchGoalPlan,
  type WorkbenchGoalDetail,
  type TaskDetailSnapshot,
  WorkbenchGoalMaterialIds,
  WorkbenchGoalLeafResult,
  WorkbenchGoalExecutionAnswers,
  WorkbenchGoalRunPayload,
  GOAL_EXECUTOR_NAME,
  GOAL_EXECUTOR_VERSION,
  type SubmitWorkbenchGoal,
  type SendWorkbenchDirectGoalMessage,
  type WorkbenchGoalReviewRequirements,
  type WorkbenchPinnedGoalPlan,
} from "@t3tools/contracts";
import { isModelDispatchable } from "../../../../packages/workbench-core/src/agents/domain/AgentAvailability.ts";
import {
  validateOrganization,
  type OrgNode,
} from "../../../../packages/workbench-core/src/teams/organization/Organization.ts";
import { createWorkbenchReviewSqliteStore } from "../../../../packages/workbench-adapters/src/sqlite/workbenchReviewSqliteStore.ts";
import type { WorkbenchReviewStep } from "../../../../packages/workbench-core/src/tasks/workbenchReview.ts";
import { createWorkbenchReviewService } from "../../../../packages/workbench-core/src/tasks/workbenchReviewService.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as T3AgentDeltaFile from "./t3AgentDeltaFile.ts";
import { modelsForInstance } from "./t3AgentInstanceStore.ts";
import { WorkflowAgents, type AgentTurn } from "../workflows/WorkflowAgents.ts";
import * as WorkflowProviderChecks from "../workflows/WorkflowProviderChecks.ts";
import { jsonSchemaOf, RunContext, step, type InRun } from "../workflows/workflow.ts";
import { layersOf } from "../workflows/workbenchExecutor.ts";
import { SnapshotStep } from "./WorkbenchSchema.ts";
import { GoalProject } from "./goalProjectLocation.ts";
import { WorkbenchFiles, type WorkbenchFilesError } from "./files/WorkbenchFiles.ts";
import { agentTrailAvailability } from "./agentTrailAvailability.ts";
import { attemptEvidence } from "./attemptEvidence.ts";
import { isSqliteBusy } from "./workbenchSqlite.ts";
import { goalLeafPrompt, goalAnswerPrompt } from "./workbenchGoalPrompts.ts";
import {
  GoalDatabase,
  GoalError,
  followupKey,
  goalKey,
  goalTaskId,
  openGoalStore,
  pendingFollowup,
  recordGoalMessage,
  sameGoalReviewRequirements,
  type GoalActivity,
  type GoalContext,
  type GoalState,
} from "./WorkbenchGoalStore.ts";

type GoalReviewRuleRef = WorkbenchGoalReviewRequirements["rules"][number];
interface AgentActivityOptions {
  readonly followupRunKey?: string;
  readonly outputOnDecodeFailure?: Schema.Json;
}

const ruleKey = ({ ownerNodeId, ruleId }: GoalReviewRuleRef) =>
  JSON.stringify([ownerNodeId, ruleId]);
const gateSegment = (id: string) => id.replaceAll("%", "%25").replaceAll("/", "%2F");
// Existing review records keep the gate IDs written by the pinned legacy plan.
const gateId = (stepId: string, ownerNodeId: string, ruleId: string, scoped: boolean) =>
  scoped
    ? `review/${stepId}/${gateSegment(ownerNodeId)}/${gateSegment(ruleId)}`
    : `review/${stepId}/${ownerNodeId}/${ruleId}`;

function reviewRequirementsIssue(
  requirements: WorkbenchGoalReviewRequirements,
  context: GoalContext,
) {
  if (requirements.teamId !== context.teamId)
    return "The project’s team changed. Select review rules from the current team and reply here.";
  for (const ref of requirements.rules) {
    const owner = context.organization.nodes.find((node) => node.id === ref.ownerNodeId);
    const matches = owner?.reviewRules.filter((rule) => rule.id === ref.ruleId) ?? [];
    if (matches.length !== 1)
      return `Required review ${ref.ruleId} on ${owner?.name ?? ref.ownerNodeId} is missing or ambiguous. Fix the organization or select a replacement review and reply here.`;
    const reviewer = context.organization.nodes.find(
      (node) => node.id === matches[0]!.reviewerNodeId,
    );
    if (reviewer?.assignee?.kind !== "person" || !reviewer.assignee.personId.trim())
      return `Required review ${ref.ruleId} on ${owner!.name} needs an assigned human reviewer. Fix the organization or select a replacement review and reply here.`;
  }
}

const goalReviewGates = Effect.fn("WorkbenchGoals.reviewGates")(function* (
  steps: WorkbenchGoalPlan["steps"],
  nodes: readonly OrgNode[],
  requirements: WorkbenchGoalReviewRequirements | undefined,
) {
  const reviewSteps: WorkbenchReviewStep[] = [];
  const gates = new Map<string, string[]>();
  const covered = new Set<string>();
  for (const item of steps) {
    const ancestors = new Set([item.nodeId]);
    for (let depth = 0; depth < nodes.length; depth++) {
      for (const node of nodes)
        if (ancestors.has(node.id)) for (const parent of node.parentIds) ancestors.add(parent);
    }
    const scopedNodes = nodes.filter((node) => ancestors.has(node.id));
    const requested = new Set(item.reviewRuleIds);
    const unmatched = new Set(requested);
    const refs = new Set(item.reviewRules?.map(ruleKey));
    if (requirements) {
      for (const id of requested) {
        const matches = scopedNodes.flatMap((node) =>
          node.reviewRules.filter((rule) => rule.id === id),
        );
        if (matches.length > 1)
          return yield* invalid(
            `Step ${item.id} must identify the owner role for ambiguous review rule ${id}. Reply here to retry planning.`,
          );
      }
    }
    for (const node of scopedNodes) {
      for (const rule of node.reviewRules) {
        const ref = ruleKey({ ownerNodeId: node.id, ruleId: rule.id });
        const explicit = refs.has(ref) || requested.has(rule.id);
        const automatic =
          rule.required && (rule.taskType === "*" || rule.taskType === item.taskType);
        if (!explicit && !automatic) continue;
        if (requirements && node.reviewRules.filter((entry) => entry.id === rule.id).length !== 1)
          return yield* invalid(
            `Review rule ${rule.id} on ${node.name} is duplicated. Fix the organization and reply here.`,
          );
        refs.delete(ref);
        unmatched.delete(rule.id);
        covered.add(ref);
        const reviewer = nodes.find((entry) => entry.id === rule.reviewerNodeId);
        if (
          reviewer?.assignee?.kind !== "person" ||
          (requirements && !reviewer.assignee.personId.trim())
        )
          return yield* invalid(
            `Required review ${rule.id} on ${node.name} needs an assigned human reviewer. Fix the organization and reply here.`,
          );
        const id = gateId(item.id, node.id, rule.id, requirements !== undefined);
        gates.set(item.id, [...(gates.get(item.id) ?? []), id]);
        reviewSteps.push({
          stepId: id,
          dependsOn: [item.id],
          executor: reviewer.name,
          reviewerId: reviewer.assignee.personId,
        });
      }
    }
    if (unmatched.size || refs.size)
      return yield* invalid(
        `Step ${item.id} refers to review rules outside its role or reporting chain: ${[...unmatched, ...refs].join(", ")}. Reply with what this step should produce and who should review it.`,
      );
  }
  const missing = requirements?.rules.filter((ref) => !covered.has(ruleKey(ref))) ?? [];
  if (missing.length)
    return yield* invalid(
      `The plan omitted required review for ${missing.map(({ ownerNodeId, ruleId }) => `${ruleId} on ${nodes.find((node) => node.id === ownerNodeId)?.name ?? ownerNodeId}`).join(", ")}. Reply with the output to review and the role that should produce it, or select corrected review rules.`,
    );
  return { gates, reviewSteps };
});

const canEditReviewRequirements = (task: GoalState) =>
  !task.planSaved && !task.pendingResult && !task.result && task.status === "waiting_input";

const isMaterialIds = Schema.is(WorkbenchGoalMaterialIds);

export class GoalExecution extends Context.Service<
  GoalExecution,
  {
    readonly submit: (
      projectId: string,
      actor: string,
      input: typeof SubmitWorkbenchGoal.Type,
      access?: { readonly allowMaterials: boolean },
    ) => Effect.Effect<{ taskId: string }, GoalError>;
    readonly get: (
      projectId: string,
      taskId: string,
    ) => Effect.Effect<WorkbenchGoalDetail, GoalError>;
    readonly pinnedPlan: (
      projectId: string,
      taskId: string,
    ) => Effect.Effect<WorkbenchPinnedGoalPlan, GoalError>;
    readonly message: (
      projectId: string,
      taskId: string,
      actor: string,
      input: typeof SendWorkbenchDirectGoalMessage.Type,
      access?: { readonly allowMaterials: boolean },
    ) => Effect.Effect<{ taskId: string }, GoalError>;
    readonly retryDelivery: (projectId: string, taskId: string) => Effect.Effect<void, GoalError>;
    readonly pending: Effect.Effect<readonly string[], GoalError>;
    readonly state: (taskId: string) => Effect.Effect<GoalState, GoalError>;
    readonly attachRun: (
      taskId: string,
      key: string,
      runId: string,
    ) => Effect.Effect<void, GoalError>;
    readonly prepareRun: (
      taskId: string,
      endedRun?: { readonly key: string; readonly runId: string },
    ) => Effect.Effect<
      | {
          payload: typeof WorkbenchGoalRunPayload.Type;
          name: string;
          version: number;
          followup: boolean;
          runId: string | undefined;
        }
      | undefined,
      GoalError
    >;
    readonly authorize: (
      payload: typeof WorkbenchGoalRunPayload.Type,
      runId?: string,
    ) => Effect.Effect<void, GoalError>;
    readonly fail: (taskId: string, message: string) => Effect.Effect<void, GoalError>;
    readonly cancel: (taskId: string, key: string, runId: string) => Effect.Effect<void, GoalError>;
    readonly changed: (taskId: string, reviewVersion: number) => Effect.Effect<boolean, GoalError>;
    readonly advance: (
      payload: typeof WorkbenchGoalRunPayload.Type,
      cycle: number,
    ) => Effect.Effect<typeof GoalExecutionOutcome.Type, GoalError, InRun>;
  }
>()("t3/workbench/WorkbenchGoalExecution/GoalExecution") {}

export const GoalExecutionOutcome = Schema.Struct({
  status: Schema.String,
  message: Schema.String,
  messages: Schema.Number,
  reviewVersion: Schema.Number,
});

const isGoalError = Schema.is(GoalError);
const storageFailure = (cause: unknown) =>
  isGoalError(cause)
    ? cause
    : new GoalError({
        status: 500,
        code: "storage_failed",
        message: "Goal storage failed. Retry in this conversation; saved outputs will be reused.",
        cause,
      });
const invalid = (message: string) =>
  new GoalError({ status: 422, code: "not_executable", message });
const cancelled = () =>
  new GoalError({ status: 409, code: "goal_cancelled", message: "The goal was cancelled." });
const requireOpen = (state: GoalState) => {
  if (state.status === "cancelled") throw cancelled();
};
const authorizeMaterials = (materialIds: readonly string[], allowMaterials: boolean) => {
  if (materialIds.length && !allowMaterials)
    throw new GoalError({
      status: 403,
      code: "scope_required",
      message: "File and operation permissions are required to use goal attachments.",
    });
};
const authorizeMessageMaterials = (
  task: GoalState,
  actor: string,
  materialIds: readonly string[],
  allowMaterials: boolean,
) => {
  const effective = [...(task.materialIds ?? []), ...materialIds];
  authorizeMaterials(effective, allowMaterials);
  if (effective.length && workbenchFileOwnerId(task.actor) !== workbenchFileOwnerId(actor))
    throw new GoalError({
      status: 404,
      code: "not_found",
      message: "The goal was not found for this actor.",
    });
};
const isMaterialAccessFailure = (error: GoalError) =>
  error.code === "scope_required" || error.code === "not_found";
const rejectMessage = (state: GoalState, requestId: string) => {
  const message = state.messages.find((entry) => entry.requestId === requestId);
  if (!message || message.handled) return;
  message.handled = true;
  recordGoalMessage(state, {
    id: `rejected/${requestId}`,
    role: "assistant",
    actorId: "workbench",
    text: "这条消息提交后任务新增了附件，原权限不足，未交给根节点。请由任务发起者重新发送。",
  });
};
const goalStepName = (cycle: number, key: string) => `${cycle}/${key}`;
const jsonText = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const readText = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200_000));

const make = Effect.gen(function* () {
  const { database } = yield* GoalDatabase;
  const store = yield* Effect.try({ try: () => openGoalStore(database), catch: storageFailure });
  const reviewStore = createWorkbenchReviewSqliteStore(database, { busyTimeoutMs: 0 });
  const review = createWorkbenchReviewService({ store: reviewStore });
  const workspaces = yield* GoalProject;
  const agents = yield* WorkflowAgents;
  const files = yield* WorkbenchFiles;
  const providers = yield* ProviderRegistry;
  const settings = yield* ServerSettings.ServerSettingsService;
  const agentDeltas = yield* T3AgentDeltaFile.T3AgentDeltaFile;
  const checks = yield* WorkflowProviderChecks.make;
  const io = <Value>(action: () => Value) =>
    Effect.try({ try: action, catch: storageFailure }).pipe(
      Effect.retry({
        while: ({ cause }) => isSqliteBusy(cause),
        schedule: Schedule.spaced("25 millis"),
        times: 200,
      }),
    );
  const change = (taskId: string, action: (state: GoalState) => void) =>
    io(() =>
      store.mutate(taskId, (state) => {
        requireOpen(state);
        action(state);
      }),
    );
  const fileFailure = (cause: WorkbenchFilesError) =>
    new GoalError({
      status:
        cause.code === "not_found"
          ? 404
          : cause.code === "invalid"
            ? 422
            : cause.code === "conflict"
              ? 409
              : 503,
      code: `materials_${cause.code}`,
      message: cause.message,
      cause,
    });
  const reserve = Effect.fn("WorkbenchGoals.reserveMaterials")(function* (
    projectId: string,
    taskId: string,
    actor: string,
    materialIds: readonly string[],
  ) {
    if (!isMaterialIds(materialIds))
      return yield* invalid("Attach at most 20 valid file receipts to a goal.");
    if (materialIds.length === 0) return;
    yield* files
      .reserve({
        projectId,
        taskId,
        actor: { kind: "workbench-admin", userId: actor },
        materialIds,
      })
      .pipe(Effect.mapError(fileFailure));
  });
  const capture = (task: GoalState) =>
    task.materialIds?.length
      ? files
          .capture({
            projectId: task.projectId,
            taskId: task.taskId,
            actor: { kind: "workbench-admin", userId: task.actor },
            materialIds: task.materialIds,
          })
          .pipe(Effect.mapError(fileFailure))
      : Effect.void;

  const binding = Effect.fn("WorkbenchGoals.binding")(function* (node: OrgNode | undefined) {
    if (
      !node ||
      node.type !== "role" ||
      node.assignee?.kind !== "agent" ||
      !node.models[0]?.trim()
    ) {
      return yield* invalid(
        "A required role has no runnable agent and model. Fix its binding and reply here to retry.",
      );
    }
    const model = { instanceId: node.assignee.instanceId, model: node.models[0] };
    const provider = (yield* providers.getProviders).find(
      (item) => item.instanceId === model.instanceId,
    );
    const configured = (yield* settings.getSettings.pipe(Effect.mapError(storageFailure)))
      .providerInstances[ProviderInstanceId.make(model.instanceId)];
    const deltas = yield* agentDeltas.read.pipe(Effect.mapError(storageFailure));
    if (
      !provider ||
      !(configured?.enabled ?? provider.enabled) ||
      !provider.installed ||
      provider.auth.status !== "authenticated" ||
      provider.status === "error" ||
      provider.status === "disabled" ||
      provider.availability === "unavailable" ||
      !modelsForInstance(provider, deltas).some(
        (item) => item.id === model.model && isModelDispatchable(item),
      )
    ) {
      return yield* invalid(
        `Role ${node.name} has an unavailable provider or model. Restore its connection and reply here to retry.`,
      );
    }
    if (node.tools !== null || node.tokenLimit !== null) {
      const issues = yield* checks.checkStep({
        step: node.id,
        instanceId: model.instanceId,
        limits: {
          tools: node.tools ?? [],
          totalTokens: node.tokenLimit ?? Number.MAX_SAFE_INTEGER,
        },
      });
      if (issues.length > 0)
        return yield* invalid(
          `Role ${node.name} requires limits this provider cannot enforce. Update the role constraints and reply here to retry.`,
        );
    }
    return model;
  });

  const agentActivity = Effect.fn("WorkbenchGoals.agentActivity")(function* <Value, Encoded>(
    cycle: number,
    taskId: string,
    key: string,
    stage: string,
    node: OrgNode,
    prompt: string,
    returns: Schema.Codec<Value, Encoded>,
    root: boolean,
    messages: ReadonlyArray<GoalState["messages"][number]> = [],
    options?: AgentActivityOptions,
  ) {
    const run = yield* RunContext;
    const task = yield* io(() => store.get(taskId));
    yield* io(() => {
      for (const message of messages)
        authorizeMessageMaterials(
          task,
          message.actorId ?? task.actor,
          [],
          message.allowMaterials === true,
        );
    });
    const context = task.executionContext ?? (yield* io(() => store.context(task.projectId)));
    const activityKey = `${key}/${goalKey([node, prompt])}`;
    const persist = (activity: GoalActivity, rootThread?: string) =>
      io(() =>
        store.persistActivity(taskId, activityKey, activity, rootThread, options?.followupRunKey),
      ).pipe(
        Effect.filterOrFail(Boolean, () => invalid("This follow-up attempt is no longer current.")),
      );
    let activity = yield* io(() => store.activity(taskId, activityKey));
    if (activity.output !== undefined) {
      return yield* Schema.decodeUnknownEffect(returns)(activity.output).pipe(
        Effect.mapError(() =>
          invalid("The saved agent output is invalid. Repair the task before retrying."),
        ),
      );
    }
    if (activity.failed) activity = { attempt: activity.attempt + 1 };
    const savedTurn = activity.turn;
    // Cancellation waits for the launch and its exact turn ID before reading the step records.
    const register = (start: Effect.Effect<AgentTurn, GoalError>) =>
      run.startingTurns.track(
        run.runId,
        Effect.gen(function* () {
          if ((yield* run.store.run(run.runId))?.status === "cancelled") return yield* cancelled();
          const turn = yield* start;
          yield* run.store.stepThread(
            run.runId,
            goalStepName(cycle, key),
            turn.threadId,
            turn.environment ?? null,
            turn.turnId,
          );
          return turn;
        }),
      );
    let turn: AgentTurn;
    if (!savedTurn) {
      const thread = root ? task.rootThread : undefined;
      const project =
        thread === undefined
          ? yield* workspaces
              .resolve(task.projectId, context.project, task.goal.slice(0, 100))
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new GoalError({
                      status: 422,
                      code: "workspace_unavailable",
                      message: "无法打开项目工作目录，请检查目录设置后重试。",
                      cause,
                    }),
                ),
              )
          : undefined;
      const model = yield* binding(node);
      if (activity.materialIds === undefined) {
        activity = { ...activity, materialIds: task.materialIds ?? [] };
        yield* persist(activity);
      }
      const start = agents
        .start({
          key: `workbench-goal/${taskId}/${activityKey}/${activity.attempt}`,
          origin: { runId: run.runId, workflow: GOAL_EXECUTOR_NAME, step: stage },
          title: `${stage}: ${task.goal.slice(0, 100)}`,
          prompt,
          outputSchema: jsonSchemaOf(returns, true),
          model,
          project,
          environment: undefined,
          thread,
          materials: {
            projectId: task.projectId,
            taskId,
            ownerId: task.actor,
            materialIds: activity.materialIds ?? [],
          },
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new GoalError({
                status: 422,
                code: "agent_start_failed",
                message: `The ${stage} agent could not start. Check its provider and reply here to retry.`,
                cause,
              }),
          ),
        );
      turn = yield* register(start);
      activity = { ...activity, turn };
      const rootThread = root ? turn.threadId : undefined;
      yield* persist(activity, rootThread);
    } else {
      turn = yield* register(Effect.succeed(savedTurn));
    }
    const ended = yield* agents.result(turn).pipe(
      Effect.mapError(
        (cause) =>
          new GoalError({
            status: 422,
            code: "agent_result_unavailable",
            message: `The ${stage} agent's result could not be read. Reply here to reconnect to the same turn.`,
            cause,
          }),
      ),
    );
    if ((yield* run.store.run(run.runId))?.status === "cancelled") return yield* cancelled();
    if (ended.ending !== "completed") {
      yield* persist({ ...activity, failed: true });
      const reason = ended.ending === "failed" && ended.detail !== "failed" ? ended.detail : "";
      return yield* invalid(
        `The ${stage} branch ${ended.ending}.${reason ? ` ${reason}` : ""} Reply here to retry; successful branches are retained.`,
      );
    }
    let output =
      ended.output === undefined && stage === "message" && ended.reply.trim()
        ? ended.reply
        : ended.output;
    const decodeOutput = Schema.decodeUnknownEffect(returns, { onExcessProperty: "error" });
    const decoded = yield* decodeOutput(output).pipe(
      Effect.catchTags({
        SchemaError: (error) => {
          if (options?.outputOnDecodeFailure === undefined) return Effect.fail(error);
          output = options.outputOnDecodeFailure;
          return decodeOutput(output);
        },
      }),
      Effect.mapError(() =>
        invalid(`The ${stage} agent did not return the required output. Reply here to retry.`),
      ),
      Effect.tapError(() => persist({ ...activity, failed: true })),
    );
    if (output === undefined) return yield* invalid(`The ${stage} agent returned no output.`);
    yield* persist({ ...activity, output });
    return decoded;
  });

  const saveResult = Effect.fn("WorkbenchGoals.saveResult")(function* (
    taskId: string,
    result: NonNullable<GoalState["pendingResult"]>,
  ) {
    yield* io(() => store.complete(taskId, result.text, result.actorId)).pipe(
      Effect.catch((error) =>
        change(taskId, (state) => {
          delete state.retryDelivery;
          if (!state.result) {
            state.status = "pending_delivery";
            state.message = error.message;
          }
        }),
      ),
    );
  });

  const execute = Effect.fn("WorkbenchGoals.execute")(function* (
    { taskId, key }: typeof WorkbenchGoalRunPayload.Type,
    cycle: number,
  ) {
    const run = yield* RunContext;
    const call = Effect.fnUntraced(function* <Value, Encoded>(
      key: string,
      stage: string,
      node: OrgNode,
      prompt: string,
      returns: Schema.Codec<Value, Encoded>,
      root: boolean,
      messages: ReadonlyArray<GoalState["messages"][number]> = [],
      options?: AgentActivityOptions,
    ) {
      if (messages.length) {
        const current = yield* io(() => store.get(taskId));
        yield* io(() => {
          for (const message of messages)
            authorizeMessageMaterials(
              current,
              message.actorId ?? current.actor,
              [],
              message.allowMaterials === true,
            );
        });
      }
      const result = yield* step.try(
        goalStepName(cycle, key),
        { returns, retry: { times: 0 } },
        agentActivity(
          cycle,
          taskId,
          key,
          stage,
          node,
          prompt,
          returns,
          root,
          messages,
          options,
        ).pipe(Effect.provideService(RunContext, run)),
      );
      if (result.outcome === "failed") return yield* invalid(result.reason);
      return result.value;
    });
    let task = yield* io(() => store.get(taskId));
    if (task.result && !pendingFollowup(task, key)) return;
    if (task.pendingResult && !task.messages.some((message) => !message.handled)) {
      yield* saveResult(taskId, task.pendingResult);
      return;
    }
    if (
      task.materialIds?.length &&
      task.messages.some(
        (entry) =>
          !entry.handled &&
          (!entry.allowMaterials ||
            workbenchFileOwnerId(entry.actorId ?? "") !== workbenchFileOwnerId(task.actor)),
      )
    ) {
      task = yield* change(taskId, (state) => {
        if (state.result && !pendingFollowup(state, key)) return;
        for (const entry of state.messages)
          if (
            !entry.handled &&
            (!entry.allowMaterials ||
              workbenchFileOwnerId(entry.actorId ?? "") !== workbenchFileOwnerId(state.actor))
          )
            rejectMessage(state, entry.requestId);
      });
    }
    yield* capture(task);
    if (task.planSaved) yield* io(() => store.verifyPlan(task));
    const context = task.executionContext ?? (yield* io(() => store.context(task.projectId)));
    if (task.planSaved && validateOrganization(context.organization).length > 0)
      return yield* invalid(
        "The organization is invalid. Save a valid organization and reply here to retry.",
      );
    const root = context.organization.nodes.find(
      (node) => node.id === context.organization.rootNodeId,
    );
    if (!root)
      return yield* invalid("The project has no root role. Save the organization and retry here.");
    const messages = task.messages.filter(
      (item) =>
        !item.handled &&
        (!task.result || key === followupKey(taskId, item.requestId, item.followupAttempt)),
    );
    for (const message of messages) {
      const waiting = task.steps.filter((item) => item.status === "waiting_input");
      if (!task.result && task.planSaved && waiting.length > 0) {
        const response = yield* call(
          `clarification-answer/${message.requestId}`,
          "clarification-answer",
          root,
          goalAnswerPrompt(task.goal, waiting, message.text),
          WorkbenchGoalExecutionAnswers.check(
            Schema.makeFilter(
              (response) =>
                new Set(response.answers.map((answer) => answer.stepId)).size ===
                  response.answers.length &&
                response.answers.every((answer) =>
                  waiting.some((item) => item.id === answer.stepId),
                ),
              { expected: "unique answers for waiting subtasks" },
            ),
          ),
          true,
          [message],
        );
        task = yield* change(taskId, (state) => {
          for (const answer of response.answers) {
            const target = state.steps.find((item) => item.id === answer.stepId)!;
            target.clarifications = [
              ...(target.clarifications ?? []),
              {
                question: target.message!,
                answer: answer.input,
                requestId: message.requestId,
              },
            ];
            target.status = "pending";
            delete target.message;
          }
          state.messages.find((item) => item.requestId === message.requestId)!.handled = true;
          state.status = "running";
          state.message = response.message;
          recordGoalMessage(state, {
            id: `reply/${message.requestId}`,
            role: "assistant",
            text: response.message,
            actorId: root.id,
          });
        });
        continue;
      }
      if (!task.result && !task.planSaved) {
        if (task.status === "waiting_input" || task.status === "failed") {
          task = yield* change(taskId, (state) => {
            state.round++;
            state.status = "queued";
          });
        }
        break;
      }
      const response = yield* call(
        `message/${message.requestId}`,
        "message",
        root,
        `Reply as the root role to this user message in the original goal conversation.\nOriginal goal: ${task.goal}\nTask status: ${task.status}\nUser: ${message.text}`,
        readText,
        true,
        [message],
        task.result ? { followupRunKey: key } : undefined,
      ).pipe(Effect.catchIf(isMaterialAccessFailure, () => Effect.undefined));
      if (response === undefined) {
        task = yield* change(taskId, (state) => {
          if (!state.result || pendingFollowup(state, key)) rejectMessage(state, message.requestId);
        });
        continue;
      }
      task = yield* change(taskId, (state) => {
        const pending = state.messages.find((item) => item.requestId === message.requestId);
        if (!pending || pending.handled || (state.result && !pendingFollowup(state, key))) return;
        pending.handled = true;
        state.message = response;
        recordGoalMessage(state, {
          id: `reply/${message.requestId}`,
          role: "assistant",
          text: response,
          actorId: root.id,
        });
      });
    }
    if (task.result || task.status === "completed") return;
    if (task.pendingResult) {
      yield* saveResult(taskId, task.pendingResult);
      return;
    }
    if (
      !task.planSaved &&
      task.status === "waiting_input" &&
      !task.messages.some((item) => !item.handled)
    )
      return;

    if (!task.planSaved) {
      task = yield* change(taskId, (state) => {
        state.status = "planning";
      });
      const incoming = task.messages.filter((item) => !item.handled);
      const requirements =
        incoming.findLast((item) => item.reviewRequirements)?.reviewRequirements ??
        (task.reviewRequirements?.rules.length
          ? task.reviewRequirements
          : { teamId: context.teamId, rules: [] });
      const clarifyPlan = (feedback: string) =>
        change(taskId, (state) => {
          state.reviewRequirements = requirements;
          state.teamId = context.teamId;
          state.revision = context.revision;
          state.message = feedback;
          state.status = "waiting_input";
          recordGoalMessage(state, {
            id: `plan/${state.round}`,
            role: "assistant",
            text: feedback,
            actorId: root.id,
          });
          for (const item of state.messages)
            if (incoming.some((entry) => entry.requestId === item.requestId)) item.handled = true;
        });
      const requirementIssue = reviewRequirementsIssue(requirements, context);
      if (requirementIssue) {
        yield* clarifyPlan(requirementIssue);
        return;
      }
      if (validateOrganization(context.organization).length > 0)
        return yield* invalid(
          "The organization is invalid. Save a valid organization and reply here to retry.",
        );
      const agentIds = context.organization.nodes
        .filter((node) => node.id !== root.id && node.assignee?.kind === "agent")
        .map((node) => node.id);
      const organization = {
        rootNodeId: root.id,
        nodes: context.organization.nodes.map((node) => ({
          id: node.id,
          name: node.name,
          type: node.type,
          responsibility: node.responsibility,
          parentIds: node.parentIds,
          assigneeKind: node.assignee?.kind ?? null,
          reviewRules: node.reviewRules,
        })),
      };
      const plan = yield* call(
        `plan/${task.round}`,
        "plan",
        root,
        `Plan the team's execution. Use these exact Agent role IDs: ${jsonText(agentIds)}. Model research acceptance, writing, and verification as separate Agent steps whenever the process requires them. Put the producer's step ID in the dependencies of work that needs its output. For every required human decision, put its exact {ownerNodeId, ruleId} in reviewRules on the step producing the material to review. Cover every goal review requirement below. The runtime will wait for approval before starting downstream steps or saving the final result. Use rules from that role or its ancestors. If a needed human decision cannot be expressed using those rules, ask how to configure it: needsInput=true, steps=[]. Include a concrete expectedOutput for each step, including the material the root needs to produce the final deliverable. Return id, nodeId, input, dependsOn, expectedOutput, taskType, reviewRules. If essential information is missing, set needsInput=true, steps=[] and ask a specific question in message. Never request internal thread ids.\nRoot instructions: ${root.prompt}\nOriginal goal: ${task.goal}\nOrganization: ${jsonText(organization)}\nRequired goal reviews: ${jsonText(requirements.rules)}\nPrevious planning feedback: ${task.round ? task.message : ""}\nUser answers: ${jsonText(incoming.map((item) => item.text))}`,
        WorkbenchGoalPlan,
        true,
        incoming,
        requirements.rules.length
          ? {
              outputOnDecodeFailure: {
                message:
                  "The planning agent did not return a valid plan. Reply with what should be reviewed and which role should produce it, or update the required reviews.",
                needsInput: true,
                steps: [],
              } satisfies WorkbenchGoalPlan,
            }
          : undefined,
      ).pipe(Effect.catchIf(isMaterialAccessFailure, () => Effect.undefined));
      if (plan === undefined) {
        yield* change(taskId, (state) => {
          for (const entry of state.messages) {
            if (
              !entry.handled &&
              (!entry.allowMaterials ||
                workbenchFileOwnerId(entry.actorId ?? "") !== workbenchFileOwnerId(state.actor))
            )
              rejectMessage(state, entry.requestId);
          }
          state.status = "waiting_input";
          state.message = "请使用有权读取任务材料的账号向根节点回复。";
        });
        return;
      }
      if (plan.needsInput && plan.steps.length > 0)
        return yield* invalid(
          "The planner mixed a question with executable work. Reply here to request a corrected plan.",
        );
      if (!plan.needsInput && plan.steps.length === 0)
        return yield* invalid(
          "The planner returned no executable work. Reply here to retry planning.",
        );
      if (plan.needsInput) {
        yield* clarifyPlan(plan.message);
        return;
      }
      const ids = new Set(plan.steps.map((item) => item.id));
      if (
        ids.size !== plan.steps.length ||
        plan.steps.some(
          (item) =>
            !/^[A-Za-z][A-Za-z0-9_-]*$/.test(item.id) ||
            !agentIds.includes(item.nodeId) ||
            !item.expectedOutput.trim() ||
            !item.taskType.trim(),
        )
      )
        return yield* invalid(
          "The plan has an invalid step, owner, or expected output. Reply here to request a corrected plan.",
        );
      const layers = layersOf(plan.steps);
      if (typeof layers === "string") return yield* invalid(layers);
      const gateCheck = yield* Effect.result(
        goalReviewGates(plan.steps, context.organization.nodes, requirements),
      );
      if (gateCheck._tag === "Failure") {
        yield* clarifyPlan(gateCheck.failure.message);
        return;
      }
      task = yield* change(taskId, (state) => {
        const current = store.context(state.projectId);
        if (
          current.teamId !== context.teamId ||
          current.revision !== context.revision ||
          current.project !== context.project
        )
          throw invalid("项目或团队配置在规划期间已变更，请在根节点会话中重试。");
        state.executionContext = context;
        state.reviewRequirements = requirements;
        state.steps = plan.steps.map((item) => ({
          ...item,
          dependsOn: [...item.dependsOn],
          status: "pending",
          attempt: 1,
        }));
        store.pinPlan(state, context);
        state.revision = context.revision;
        state.teamId = context.teamId;
        const summary = "已固定本次执行计划。运行进度中可查看执行步骤、依赖、预期产出和人工评审。";
        state.message = summary;
        recordGoalMessage(state, {
          id: `plan/${state.round}`,
          role: "assistant",
          text: summary,
          actorId: root.id,
        });
        state.planSaved = true;
        state.status = "running";
        for (const item of state.messages)
          if (incoming.some((entry) => entry.requestId === item.requestId)) item.handled = true;
      });
    }
    if (task.revision !== context.revision)
      return yield* invalid(
        "The organization changed after planning. Restore the pinned revision or submit a new goal; no stale assignments were dispatched.",
      );
    const steps = yield* Effect.forEach(task.steps, (item) =>
      Effect.gen(function* () {
        const node = context.organization.nodes.find((candidate) => candidate.id === item.nodeId);
        if (!node || node.id === root.id || node.assignee?.kind !== "agent")
          return yield* invalid(
            `Step ${item.id} is not bound to an execution role. Reply here to correct the plan.`,
          );
        if (
          !item.id.trim() ||
          item.id.includes("/") ||
          !item.expectedOutput.trim() ||
          !item.taskType.trim()
        )
          return yield* invalid(
            "The plan contains an invalid subtask identifier or expected output.",
          );
        const model =
          item.status === "succeeded" &&
          item.output &&
          node.assignee?.kind === "agent" &&
          node.models[0]
            ? { instanceId: node.assignee.instanceId, model: node.models[0] }
            : yield* binding(node);
        return new SnapshotStep({
          id: item.id,
          name: node.name,
          agentInstanceId: model.instanceId,
          model: model.model,
          brief: item.input,
          dependsOn: item.dependsOn,
        });
      }),
    );
    if (steps.length === 0) return yield* invalid("The plan has no steps to run.");
    if (new Set(steps.map((step) => step.id)).size !== steps.length)
      return yield* invalid("Each planned subtask must have a unique identifier.");
    const layers = layersOf(steps);
    if (typeof layers === "string") return yield* invalid(layers);

    const reviewSteps: WorkbenchReviewStep[] = steps.map((item) => ({
      stepId: item.id,
      dependsOn: [...(item.dependsOn ?? [])],
      executor: item.name,
    }));
    const { gates, reviewSteps: approvalSteps } = yield* goalReviewGates(
      task.steps,
      context.organization.nodes,
      task.reviewRequirements,
    );
    reviewSteps.push(...approvalSteps);
    yield* io(() => {
      if (!review.getTask(taskId)) review.createTask({ taskId, steps: reviewSteps });
      const failed = store.get(taskId).steps.filter((item) => item.status === "failed");
      if (failed.length > 0)
        reviewStore.mutateTask(taskId, (state) => {
          for (const item of failed) {
            const run = state.stepRuns[item.id]!;
            if (run.attempt === item.attempt) {
              run.attempt++;
              run.status = "pending";
            }
          }
          return state;
        });
    });
    yield* change(taskId, (state) => {
      state.status = "running";
    });
    for (const group of layers) {
      const reviewed = yield* io(() => review.getTask(taskId)!);
      const ready = group.filter(
        (item) =>
          task.steps.find((entry) => entry.id === item.id)?.status !== "waiting_input" &&
          (item.dependsOn ?? []).every(
            (upstream) =>
              reviewed.stepRuns[upstream]?.status === "succeeded" &&
              (gates.get(upstream) ?? []).every(
                (id) => reviewed.stepRuns[id]?.status === "approved",
              ),
          ),
      );
      yield* Effect.forEach(
        ready,
        (entry) =>
          Effect.gen(function* () {
            const current = yield* io(() => store.get(taskId));
            const item = current.steps.find((candidate) => candidate.id === entry.id)!;
            const attempt = reviewed.stepRuns[item.id]!.attempt;
            if (item.status === "succeeded" && item.attempt === attempt) return;
            const returned = reviewed.reviews.findLast(
              (record) =>
                record.status === "returned" &&
                record.returnToStepId === item.id &&
                reviewed.stepRuns[record.stepId]?.attempt === record.attempt + 1,
            );
            const rework =
              current.rework?.[item.id] ??
              (returned && item.attempt < attempt
                ? {
                    review: returned,
                    ...(item.output === undefined ? {} : { output: item.output }),
                  }
                : undefined);
            yield* change(taskId, (state) => {
              if (rework) (state.rework ??= {})[item.id] = rework;
              const target = state.steps.find((candidate) => candidate.id === item.id)!;
              target.status = "running";
              target.attempt = attempt;
              delete target.message;
              delete target.output;
            });
            const role = context.organization.nodes.find(
              (candidate) => candidate.id === item.nodeId,
            )!;
            const upstream = item.dependsOn.map((id) => ({
              id,
              output: current.steps.find((candidate) => candidate.id === id)?.output,
            }));
            const output = yield* call(
              `leaf/${item.id}/${attempt}/${item.clarifications?.length ?? 0}`,
              item.id,
              role,
              goalLeafPrompt({ role, goal: current.goal, step: item, attempt, upstream, rework }),
              WorkbenchGoalLeafResult,
              false,
            );
            if (output.needsInput) {
              yield* change(taskId, (state) => {
                const target = state.steps.find((candidate) => candidate.id === item.id)!;
                target.status = "waiting_input";
                target.message = output.text;
              });
              return;
            }
            yield* io(() => review.completeStep({ taskId, stepId: item.id, attempt }));
            yield* change(taskId, (state) => {
              const target = state.steps.find((candidate) => candidate.id === item.id)!;
              target.output = output.text;
              target.status = "succeeded";
              delete state.rework?.[item.id];
            });
          }).pipe(
            Effect.catch((error) =>
              Effect.gen(function* () {
                if ((yield* run.store.run(run.runId))?.status === "cancelled") return;
                yield* change(taskId, (state) => {
                  const item = state.steps.find((candidate) => candidate.id === entry.id)!;
                  item.status = "failed";
                  item.message = error.message;
                });
              }),
            ),
          ),
        { concurrency: 8, discard: true },
      );
    }
    if ((yield* run.store.run(run.runId))?.status === "cancelled") return;
    task = yield* io(() => store.get(taskId));
    const waiting = task.steps.filter((item) => item.status === "waiting_input");
    if (waiting.length > 0) {
      const key = `clarification/${goalKey(waiting.map((item) => [item.id, item.attempt, item.clarifications, item.message]))}`;
      const question = yield* call(
        key,
        "clarification",
        root,
        `Ask the user for missing execution information in the original root conversation. Explain what is needed without claiming these subtasks succeeded. Mention any independently failed branches and their recovery needs.\nRoot instructions: ${root.prompt}\nOriginal goal: ${task.goal}\nWaiting subtasks: ${jsonText(waiting)}\nFailed subtasks: ${jsonText(task.steps.filter((item) => item.status === "failed"))}`,
        readText,
        true,
      );
      yield* change(taskId, (state) => {
        state.status = "waiting_input";
        state.message = question;
        recordGoalMessage(state, { id: key, role: "assistant", text: question, actorId: root.id });
      });
      return;
    }
    if (task.steps.some((item) => item.status === "failed"))
      return yield* invalid(
        task.steps
          .filter((item) => item.status === "failed")
          .map((item) => `${item.id}: ${item.message}`)
          .join("\n"),
      );
    const reviewed = yield* io(() => review.getTask(taskId)!);
    if ([...gates.values()].flat().some((id) => reviewed.stepRuns[id]?.status !== "approved")) {
      yield* change(taskId, (state) => {
        state.status = "waiting_review";
        state.message =
          "Required review is pending. Use the review panel to approve or return this output.";
      });
      return;
    }
    task = yield* io(() => store.get(taskId));
    if (task.steps.some((item) => item.status !== "succeeded" || !item.output))
      return yield* invalid("Required subtask outputs are missing. Reply here to retry.");
    const result = yield* call(
      `synthesis/${goalKey(task.steps.map((item) => [item.id, item.attempt, item.output]))}`,
      "synthesis",
      root,
      `Write the team's formal conclusion addressing the original goal. Synthesize the verified subtask outputs, do not merely concatenate them.\nRoot instructions: ${root.prompt}\nOriginal goal: ${task.goal}\nOutputs with subtask and attempt identifiers: ${jsonText(task.steps)}\nReviews: ${jsonText(reviewed.reviews)}`,
      readText,
      true,
    );
    const pendingResult = { text: result, actorId: root.id };
    yield* change(taskId, (state) => {
      state.pendingResult = pendingResult;
      state.status = "saving";
      state.message = "Saving the formal result.";
    });
    yield* saveResult(taskId, pendingResult);
  });

  const cancelGoal = Effect.fn("GoalExecution.cancel")(function* (
    taskId: string,
    key: string,
    runId: string,
  ) {
    yield* io(() =>
      store.mutate(taskId, (state) => {
        if (state.status === "cancelled") return;
        if (!state.runIntents?.[key] || (state.runIds?.[key] && state.runIds[key] !== runId))
          throw invalid("The registered goal run identity changed.");
        (state.runIds ??= {})[key] = runId;
        if (state.result) {
          const message = pendingFollowup(state, key);
          if (message) {
            message.handled = true;
            state.message = cancelled().message;
          }
          return;
        }
        if (state.execution) state.execution = { ...state.execution, runId };
        state.status = "cancelled";
        state.message = cancelled().message;
        delete state.retryDelivery;
        for (const message of state.messages) message.handled = true;
        for (const step of state.steps) {
          if (step.status !== "succeeded" && step.status !== "failed") step.status = "cancelled";
        }
      }),
    );
  });

  const scopedTask = (projectId: string, taskId: string) =>
    io(() => {
      const task = store.get(taskId);
      if (task.projectId !== projectId)
        throw new GoalError({
          status: 404,
          code: "not_found",
          message: "The goal was not found in this project.",
        });
      return task;
    });
  return GoalExecution.of({
    submit: Effect.fn("WorkbenchGoals.submit")(function* (projectId, actor, input, access) {
      if (!input.goal.trim() || !input.requestId.trim())
        return yield* invalid("A nonblank goal and requestId are required.");
      const existing = yield* io(() => store.byRequest(projectId, input.requestId));
      yield* io(() =>
        authorizeMaterials(
          [...(existing?.materialIds ?? []), ...(input.materialIds ?? [])],
          access?.allowMaterials === true,
        ),
      );
      if (!existing)
        yield* reserve(
          projectId,
          goalTaskId(projectId, input.requestId),
          actor,
          input.materialIds ?? [],
        );
      const task = yield* io(() =>
        store.create(projectId, actor, input, (state) =>
          authorizeMaterials(state.materialIds ?? [], access?.allowMaterials === true),
        ),
      );
      yield* capture(task);
      return { taskId: task.taskId };
    }),
    get: Effect.fn("WorkbenchGoals.get")(function* (projectId, taskId) {
      const task = yield* scopedTask(projectId, taskId);
      const {
        taskId: id,
        goal,
        status,
        message,
        result,
        steps,
        conversation,
        materialIds,
        reviewRequirements,
        execution,
      } = task;
      const reviewState = yield* io(() => review.getTask(taskId));
      const recordedGates = reviewState?.task.steps.filter((step) => step.reviewerId) ?? [];
      const roles = task.executionContext?.organization.nodes ?? [];
      const graph: TaskDetailSnapshot["graph"] = {
        steps: [
          ...steps.map((step): TaskDetailSnapshot["graph"]["steps"][number] => ({
            id: step.id,
            title: step.taskType,
            agentName: roles.find((role) => role.id === step.nodeId)?.name ?? "",
            kind: "execution",
            expectedOutput: step.expectedOutput,
            attempt: step.attempt,
            status:
              step.status === "succeeded"
                ? "done"
                : step.status === "waiting_input"
                  ? "waiting-input"
                  : step.status === "waiting_review"
                    ? "waiting-review"
                    : step.status,
          })),
          ...recordedGates.map((gate): TaskDetailSnapshot["graph"]["steps"][number] => {
            const run = reviewState?.stepRuns[gate.stepId];
            const producer = gate.dependsOn[0];
            const rule =
              producer === undefined
                ? undefined
                : roles.flatMap((role) =>
                    role.reviewRules.filter(
                      (rule) =>
                        gate.stepId ===
                        gateId(producer, role.id, rule.id, reviewRequirements !== undefined),
                    ),
                  )[0];
            return {
              id: gate.stepId,
              title: rule?.taskType === "*" ? gate.executor : (rule?.taskType ?? gate.executor),
              agentName: gate.executor,
              kind: "humanReview",
              attempt: run?.attempt ?? 1,
              status:
                run?.status === "approved"
                  ? "done"
                  : run?.status === "waitingReview"
                    ? "waiting-review"
                    : "pending",
            };
          }),
        ],
        edges: [
          ...steps.flatMap((step) =>
            step.dependsOn.flatMap((from) => {
              const gates = recordedGates.filter((gate) => gate.dependsOn.includes(from));
              return gates.length
                ? gates.map((gate) => ({ from: gate.stepId, to: step.id }))
                : [{ from, to: step.id }];
            }),
          ),
          ...recordedGates.flatMap((gate) =>
            gate.dependsOn.map((from) => ({ from, to: gate.stepId })),
          ),
        ],
      };
      const approvalEvidence = graph.steps.flatMap((step) => {
        if (step.kind !== "humanReview" || step.attempt === undefined) return [];
        const decision = reviewState?.reviews.findLast(
          (record) => record.stepId === step.id && record.attempt === step.attempt,
        );
        const waiting = step.status === "waiting-review";
        return [
          attemptEvidence({
            stepId: step.id,
            attempt: step.attempt,
            status: step.status,
            ...(waiting && { waitReason: "approval" }),
            journal: decision?.decidedAt
              ? [
                  {
                    id: `${step.id}/${step.attempt}/${decision.status}`,
                    kind: "review",
                    title: "人工评审决定",
                    time: decision.decidedAt,
                    actor: "T3",
                    stepId: step.id,
                  },
                ]
              : [],
          }),
        ];
      });
      const detail: TaskDetailSnapshot = {
        taskId,
        title: goal,
        status:
          status === "queued" || status === "planning"
            ? "planning"
            : status === "waiting_input"
              ? "awaiting-input"
              : status === "waiting_review"
                ? "awaiting-review"
                : status === "pending_delivery"
                  ? "pending-delivery"
                  : status === "completed"
                    ? "done"
                    : status === "saving"
                      ? "running"
                      : status,
        workflowVersion: execution?.workflowVersionId ?? "",
        planOrigin: "goal",
        completedSteps: graph.steps.filter((step) => step.status === "done").length,
        totalSteps: graph.steps.length,
        graph,
        ...(approvalEvidence.length > 0 && { attemptEvidence: approvalEvidence }),
        activities: [],
        agentTrail: agentTrailAvailability("unlinked"),
        conversations: [
          {
            scope: { taskId, projectId, kind: "project-assistant", stepId: null },
            label: "根节点会话",
          },
        ],
      };
      const teamId = task.executionContext?.teamId ?? task.teamId;
      return {
        taskId: id,
        detail,
        ...(execution && { execution }),
        ...(teamId && { teamId }),
        goal,
        status,
        message,
        result,
        steps,
        ...(materialIds && { materialIds }),
        ...(reviewRequirements?.rules.length ? { reviewRequirements } : {}),
        ...(canEditReviewRequirements(task) && { canEditReviewRequirements: true }),
        ...(conversation && { conversation }),
        ...(task.messages.some((entry) => !entry.handled) && { replyPending: true }),
      };
    }),
    pinnedPlan: Effect.fn("WorkbenchGoals.pinnedPlan")(function* (projectId, taskId) {
      const task = yield* scopedTask(projectId, taskId);
      const plan = yield* io(() => store.pinnedPlan(task));
      if (!plan)
        return yield* new GoalError({
          status: 404,
          code: "not_found",
          message: "The pinned goal plan is unavailable.",
        });
      return plan;
    }),
    message: Effect.fn("WorkbenchGoals.message")(
      function* (projectId, taskId, actor, input, access) {
        const task = yield* scopedTask(projectId, taskId);
        if (task.status === "cancelled") return yield* cancelled();
        if (!input.text.trim() || !input.requestId.trim())
          return yield* invalid("A nonblank message and requestId are required.");
        yield* io(() =>
          authorizeMessageMaterials(
            task,
            actor,
            input.materialIds ?? [],
            access?.allowMaterials === true,
          ),
        );
        const previous = task.messages.find((item) => item.requestId === input.requestId);
        if (!previous) {
          if (input.reviewRequirements && !canEditReviewRequirements(task))
            return yield* invalid(
              "Review requirements can only change while the root goal awaits planning clarification.",
            );
          const materialIds = [
            ...new Set([...(task.materialIds ?? []), ...(input.materialIds ?? [])]),
          ];
          if (!isMaterialIds(materialIds))
            return yield* invalid("Attach at most 20 files to a goal conversation.");
          yield* reserve(projectId, taskId, actor, materialIds);
        }
        const saved = yield* change(taskId, (state) => {
          authorizeMessageMaterials(
            state,
            actor,
            input.materialIds ?? [],
            access?.allowMaterials === true,
          );
          const existing = state.messages.find((item) => item.requestId === input.requestId);
          if (
            existing &&
            (existing.text !== input.text ||
              JSON.stringify(existing.materialIds ?? []) !==
                JSON.stringify(input.materialIds ?? []) ||
              !sameGoalReviewRequirements(existing.reviewRequirements, input.reviewRequirements) ||
              (existing.actorId !== undefined && existing.actorId !== actor))
          )
            throw new GoalError({
              status: 409,
              code: "idempotency_conflict",
              message: "This requestId already belongs to a different message.",
            });
          if (!existing) {
            if (input.reviewRequirements && !canEditReviewRequirements(state))
              throw invalid(
                "Review requirements can only change while the root goal awaits planning clarification.",
              );
            const materialIds = [
              ...new Set([...(state.materialIds ?? []), ...(input.materialIds ?? [])]),
            ];
            if (!isMaterialIds(materialIds))
              throw invalid("Attach at most 20 files to a goal conversation.");
            if (materialIds.length) state.materialIds = materialIds;
            state.messages.push({
              text: input.text,
              requestId: input.requestId,
              materialIds: input.materialIds ?? [],
              allowMaterials: access?.allowMaterials === true,
              handled: false,
              actorId: actor,
              ...(input.reviewRequirements && { reviewRequirements: input.reviewRequirements }),
            });
            const key = followupKey(taskId, input.requestId);
            (state.runIntents ??= {})[key] = { key, taskId, projectId, ownerId: state.actor };
            recordGoalMessage(state, {
              id: `user/${input.requestId}`,
              role: "user",
              text: input.text,
              actorId: actor,
              ...(input.materialIds?.length ? { materialIds: input.materialIds } : {}),
              ...(input.reviewRequirements && { reviewRequirements: input.reviewRequirements }),
            });
          }
        });
        yield* capture(saved);
        return { taskId };
      },
    ),
    retryDelivery: Effect.fn("WorkbenchGoals.retryDelivery")(function* (projectId, taskId) {
      yield* scopedTask(projectId, taskId);
      yield* change(taskId, (state) => {
        if (state.result) return;
        if (!state.pendingResult || state.status !== "pending_delivery")
          throw new GoalError({
            status: 409,
            code: "delivery_not_pending",
            message: "There is no pending formal result to save.",
          });
        state.retryDelivery = true;
      });
    }),
    pending: io(() => store.pending()),
    state: Effect.fn("GoalExecution.state")((taskId: string) => io(() => store.get(taskId))),
    changed: Effect.fn("GoalExecution.changed")((taskId: string, version: number) =>
      io(() => {
        const task = store.get(taskId);
        return (
          Boolean(task.retryDelivery) ||
          task.messages.some((message) => !message.handled) ||
          (review.getTask(taskId)?.version ?? 0) !== version
        );
      }),
    ),
    prepareRun: Effect.fn("GoalExecution.prepareRun")(function* (taskId, endedRun) {
      const task =
        endedRun === undefined
          ? yield* io(() => store.get(taskId))
          : yield* change(taskId, (state) => {
              const pending = state.messages.find((message) => !message.handled);
              if (!state.result || !pending) return;
              const key = followupKey(taskId, pending.requestId, pending.followupAttempt);
              if (key !== endedRun.key || state.runIds?.[key] !== endedRun.runId) return;
              pending.followupAttempt = (pending.followupAttempt ?? 1) + 1;
              const next = followupKey(taskId, pending.requestId, pending.followupAttempt);
              (state.runIntents ??= {})[next] = {
                taskId,
                projectId: state.projectId,
                ownerId: state.actor,
                key: next,
              };
            });
      const pending = task.messages.find((message) => !message.handled);
      if (task.result && !pending) return;
      if (!task.execution)
        return yield* invalid(
          "The goal has no pinned executor identity; restore its original executor before resuming.",
        );
      const key =
        task.result && pending
          ? followupKey(taskId, pending.requestId, pending.followupAttempt)
          : `workbench-goal/${taskId}`;
      const payload = { taskId, projectId: task.projectId, ownerId: task.actor, key };
      const intent = task.runIntents?.[key];
      if (!intent || !Schema.toEquivalence(WorkbenchGoalRunPayload)(intent, payload))
        return yield* invalid(
          "The original durable goal start intent is unavailable or does not match.",
        );
      return {
        payload,
        name: task.execution.executorName,
        version: task.execution.executorVersion,
        followup: Boolean(task.result),
        runId: task.runIds?.[key],
      };
    }),
    authorize: Effect.fn("GoalExecution.authorize")(function* (payload, runId) {
      const task = yield* io(() => store.get(payload.taskId));
      if (task.status === "cancelled") return yield* cancelled();
      const intent = task.runIntents?.[payload.key];
      if (
        !intent ||
        !Schema.toEquivalence(WorkbenchGoalRunPayload)(intent, payload) ||
        task.execution?.executorName !== GOAL_EXECUTOR_NAME ||
        task.execution.executorVersion !== GOAL_EXECUTOR_VERSION ||
        (runId !== undefined &&
          task.runIds?.[payload.key] !== undefined &&
          task.runIds[payload.key] !== runId)
      )
        return yield* invalid("The executor requires the exact registered goal run intent.");
      if (task.planSaved) yield* io(() => store.verifyPlan(task));
    }),
    attachRun: Effect.fn("GoalExecution.attachRun")((taskId: string, key: string, runId: string) =>
      change(taskId, (state) => {
        if (state.runIds?.[key] && state.runIds[key] !== runId)
          throw invalid("The registered goal run identity changed.");
        (state.runIds ??= {})[key] = runId;
        if (state.execution) state.execution = { ...state.execution, runId };
      }).pipe(Effect.asVoid),
    ),
    cancel: cancelGoal,
    fail: Effect.fn("GoalExecution.fail")((taskId: string, message: string) =>
      change(taskId, (state) => {
        state.status = state.result
          ? "completed"
          : state.pendingResult
            ? "pending_delivery"
            : "failed";
        state.message = message;
      }).pipe(Effect.asVoid),
    ),
    advance: Effect.fn("GoalExecution.advance")(function* (payload, cycle) {
      const { taskId, key } = payload;
      const run = yield* RunContext;
      if (key !== `workbench-goal/${taskId}`) {
        yield* change(taskId, (state) => {
          if (!state.result || !pendingFollowup(state, key)) return;
          const attached = state.runIds?.[key];
          if (attached !== undefined && attached !== run.runId)
            throw invalid("The registered goal run identity changed.");
          (state.runIds ??= {})[key] = run.runId;
        });
      }
      yield* execute(payload, cycle).pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            if ((yield* run.store.run(run.runId))?.status === "cancelled") return;
            const needsPlan = yield* io(() => !review.getTask(taskId));
            yield* change(taskId, (state) => {
              if (state.result && !pendingFollowup(state, key)) return;
              state.status = state.result
                ? "completed"
                : state.pendingResult
                  ? "pending_delivery"
                  : "failed";
              state.message = error.message;
              if (needsPlan && !state.result && !state.pendingResult) {
                state.planSaved = false;
                delete state.executionContext;
              }
            });
          }),
        ),
      );
      const runCancelled = (yield* run.store.run(run.runId))?.status === "cancelled";
      return yield* io(() => {
        const task = store.get(taskId);
        return {
          status: runCancelled ? "cancelled" : task.status,
          message: task.message,
          messages: task.messages.length,
          reviewVersion: review.getTask(taskId)?.version ?? 0,
        };
      });
    }),
  });
});

export const layer = Layer.effect(GoalExecution, make);
