import { hashTelemetryId } from "@t3tools/shared/telemetryId";
import * as NodeSqlite from "node:sqlite";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import {
  type WorkbenchGoalBlock,
  type WorkbenchGoalHandoff,
  type WorkbenchGoalMessage,
  type WorkbenchGoalDetail,
  type WorkbenchGoalSnapshot,
  type WorkbenchGoalRunPayload,
  type SubmitWorkbenchGoal,
  type WorkbenchGoalDraft,
  GOAL_EXECUTOR_NAME,
  GOAL_EXECUTOR_VERSION,
  type WorkbenchGoalPlan,
  WorkbenchGoalReviewRequirements,
  WorkbenchGoalLeafResult,
} from "@t3tools/contracts";
import { OrganizationDraft } from "@t3tools/contracts/workbenchOrganization";
import { openProjectChatStore } from "../../../../packages/workbench-adapters/src/sqlite/projectChatStore.ts";
import { openRoleMemoryLearningStore } from "../../../../packages/workbench-adapters/src/sqlite/roleMemoryLearningStore.ts";
import { openRoleMemoryRevisions } from "../../../../packages/workbench-adapters/src/sqlite/roleMemoryRevisions.ts";
import { createWorkbenchReviewSqliteStore } from "../../../../packages/workbench-adapters/src/sqlite/workbenchReviewSqliteStore.ts";
import { locateGoalBlocks } from "../../../../packages/workbench-core/src/tasks/domain/GoalEvidence.ts";
import { createGoalReviews } from "../../../../packages/workbench-core/src/tasks/application/GoalReviews.ts";
import { createProjectChat } from "../../../../packages/workbench-core/src/projects/application/ProjectChat.ts";
import type { goalBlockerNotice } from "../../../../packages/workbench-core/src/projects/domain/ProjectChat.ts";
import { layerSchema } from "../../../../packages/workbench-adapters/src/sqlite/schema.ts";
import {
  isWorkbenchHidden,
  tombstoneTable,
} from "../../../../packages/workbench-adapters/src/sqlite/tombstones.ts";
import { ServerConfig } from "../config.ts";
import * as LocalWorkbenchUser from "./LocalWorkbenchUser.ts";
import type { AgentModel, AgentTurn } from "../workflows/WorkflowAgents.ts";
import type { WorkbenchReviewRecord } from "../../../../packages/workbench-core/src/tasks/workbenchReviewMemoryStore.ts";
import type { GoalAdjustment } from "../../../../packages/workbench-core/src/tasks/domain/GoalAdjustment.ts";
import type { WorkbenchContextReceipt } from "../../../../packages/workbench-core/src/tasks/application/ContextBudget.ts";
import type { RoleMemorySourceEvent } from "../../../../packages/workbench-core/src/teams/application/RoleMemoryLearning.ts";

export class GoalError extends Schema.TaggedError<GoalError>()("GoalError", {
  status: Schema.Number,
  code: Schema.String,
  message: Schema.String,
  currentPlanVersionId: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {}

const isGoalError = Schema.is(GoalError);
export const storageFailure = (cause: unknown) =>
  isGoalError(cause)
    ? cause
    : new GoalError({
        status: 500,
        code: "storage_failed",
        message: "Goal storage failed. Retry in this conversation; saved outputs will be reused.",
        cause,
      });

export class GoalDatabase extends Context.Service<
  GoalDatabase,
  {
    readonly database: NodeSqlite.DatabaseSync;
    readonly roleMemoryEvents: PubSub.PubSub<string>;
  }
>()("t3/workbench/WorkbenchGoalStore/GoalDatabase") {}

export const makeGoalDatabase = (database: NodeSqlite.DatabaseSync) =>
  Effect.map(PubSub.unbounded<string>(), (roleMemoryEvents) => ({ database, roleMemoryEvents }));

export const layerDatabase = Layer.effect(
  GoalDatabase,
  Effect.gen(function* () {
    const { dbPath } = yield* ServerConfig;
    const database = yield* Effect.acquireRelease(
      Effect.sync(() => new NodeSqlite.DatabaseSync(dbPath)),
      (db) => Effect.sync(() => db.close()),
    );
    return yield* makeGoalDatabase(database);
  }),
).pipe(Layer.provide(layerSchema));

export interface GoalContext {
  readonly teamId: string;
  readonly revision: number;
  readonly project: string | null;
  readonly organization: typeof OrganizationDraft.Type;
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

/**
 * A frozen round plus the internal exact leaf-activity keys per archived step. The keys are
 * stripped from the public read and let a round-addressed step read resolve only that round's
 * own attempt even when a step id or attempt ordinal recurs in another round.
 */
export type WorkbenchGoalRoundSnapshot = WorkbenchGoalDetail & {
  readonly leafKeys?: Readonly<Record<string, { readonly attempt: number; readonly key: string }>>;
};

export interface GoalState extends Omit<Mutable<WorkbenchGoalSnapshot>, "steps"> {
  steps: Array<
    Mutable<Omit<WorkbenchGoalSnapshot["steps"][number], "handoff">> & {
      handoff?: WorkbenchGoalHandoff;
      blocks?: readonly WorkbenchGoalBlock[];
    }
  >;
  projectId: string;
  actor: string;
  round: number;
  revision: number;
  rootThread?: string;
  chatRoot?: { readonly id: string; readonly name: string };
  executionContext?: GoalContext;
  rework?: Record<string, { review: WorkbenchReviewRecord; output?: string }>;
  evidenceRecoveryAttempts?: Record<string, number>;
  planSaved: boolean;
  pendingResult?: {
    text: string;
    actorId: string;
    outputVersion?: string;
    blockerEvent?: readonly [number, "pending_delivery", number];
  };
  retryDelivery?: boolean;
  reviewVersion?: number;
  runIds?: Record<string, string>;
  runIntents?: Record<string, typeof WorkbenchGoalRunPayload.Type>;
  adjustmentRunKey?: string;
  recoveryRunKey?: string;
  /** Engine runs cancelled for a replan pause, so the driver does not read them as a task cancel. */
  replanStoppedRuns?: Record<string, true>;
  /** The last completed restore, so an exact cancel replay returns the same receipt. */
  taskRestoreReceipt?: { readonly requestId: string; readonly at: string };
  failedRun?: { readonly runId: string; readonly messageCount: number };
  goalBlocker?: {
    readonly runId: string;
    readonly cycle: number;
    notice?: NonNullable<ReturnType<typeof goalBlockerNotice>>;
  };
  /** The key of the execution round currently running, when it is not the first one. */
  roundKey?: string;
  /** The last locked replan receipt, kept so a lost launch receipt reads back its round. */
  lastReplanConfirmation?: NonNullable<WorkbenchGoalSnapshot["taskReplan"]>["confirmation"];
  /** Run keys retired by a locked replan; their late cancels must never cancel the task. */
  retiredRoundKeys?: readonly string[];
  /** The latest planning-run key while a paused replan is still generating its preview. */
  replanPlanRunKey?: string;
  taskChangeReceipts?: Record<string, { fingerprint: string; pause: "pausing" | "paused" }>;
  /** Materials a replanned round locked; absent keeps legacy first-plan hashing. */
  planMaterials?: readonly string[];
  /** The plan a paused replan would run, kept with the task so a restart can adopt it. */
  replanPreview?: {
    readonly planVersionId: string;
    readonly steps: readonly WorkbenchGoalPlan["steps"][number][];
    readonly materialIds?: readonly string[];
  };
  messages: Array<{
    requestId: string;
    text: string;
    handled: boolean;
    planningInput?: boolean;
    followupAttempt?: number;
    adjustment?: GoalAdjustment;
    actorId?: string;
    materialIds?: readonly string[];
    /** Message-scoped attachments stay out of the task's shared material list. */
    messageScopedMaterials?: true;
    allowMaterials?: boolean;
    reviewRequirements?: WorkbenchGoalReviewRequirements;
    focus?: { readonly stepId: string; readonly attempt: number } | undefined;
  }>;
}

export const sameGoalReviewRequirements = Schema.toEquivalence(
  Schema.UndefinedOr(WorkbenchGoalReviewRequirements),
);

export function recordGoalMessage(state: GoalState, entry: WorkbenchGoalMessage) {
  const conversation = state.conversation ?? [
    { id: "goal", role: "user", text: state.goal, actorId: state.actor } as const,
  ];
  if (!conversation.some((message) => message.id === entry.id))
    state.conversation = [...conversation, entry];
}

export const followupKey = (taskId: string, requestId: string, attempt = 1) =>
  `workbench-goal/${taskId}/message/${goalKey(requestId)}${attempt === 1 ? "" : `/retry/${attempt}`}`;

export function pendingFollowup(state: GoalState, key: string) {
  return state.messages.find(
    (message) =>
      !message.handled &&
      key === followupKey(state.taskId, message.requestId, message.followupAttempt),
  );
}

export interface GoalActivity {
  turn?: AgentTurn;
  output?: Schema.Json;
  failed?: boolean;
  preProviderFailure?: { readonly message: string; readonly time: string };
  attempt: number;
  materialIds?: readonly string[];
  coldRebuild?: boolean;
  startModel?: AgentModel;
  memoryRevision?: number;
  planVersionId?: string | undefined;
  /** The provider's own start timestamp for this exact attempt, when it actually started. */
  providerStartedAt?: string;
  sentInput?: string;
  registeredHandoff?: WorkbenchGoalHandoff;
}

const decodeLeafResult = Schema.decodeUnknownOption(WorkbenchGoalLeafResult);
function leafOutput(output: unknown) {
  const result = decodeLeafResult(output);
  if (
    result._tag === "None" ||
    result.value.needsInput ||
    !("handoff" in result.value) ||
    !result.value.handoff
  )
    return;
  return "blocks" in result.value
    ? { output: locateGoalBlocks(result.value.blocks).text, blocks: result.value.blocks }
    : { output: result.value.text };
}

export function legacyRoundProvenance(
  task: GoalState,
  round: NonNullable<GoalState["rounds"]>[number],
) {
  if (
    task.execution?.workflowVersionId === round.planVersionId ||
    task.rounds?.some(
      (entry) => entry.roundId !== round.roundId && entry.planVersionId === round.planVersionId,
    )
  )
    return undefined;
  return task.conversation?.findLast(
    (entry) =>
      entry.role === "assistant" && entry.resultProvenance?.planVersionId === round.planVersionId,
  );
}

export const goalKey = (value: unknown) => hashTelemetryId(JSON.stringify(value));
export const goalTaskId = (projectId: string, requestId: string) =>
  goalKey(["workbench-goal", projectId, requestId]);

const decodeOrganization = Schema.decodeUnknownSync(
  Schema.Struct({ organization: OrganizationDraft }),
);

export function openGoalStore(database: NodeSqlite.DatabaseSync) {
  database.exec(`PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    ${tombstoneTable};
    CREATE TABLE IF NOT EXISTS workbench_goals (
      task_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, request_id TEXT NOT NULL,
      goal TEXT NOT NULL, snapshot TEXT NOT NULL, UNIQUE(project_id, request_id)
    );
    CREATE TABLE IF NOT EXISTS workbench_goal_activities (
      task_id TEXT NOT NULL REFERENCES workbench_goals(task_id), activity_key TEXT NOT NULL,
      snapshot TEXT NOT NULL, PRIMARY KEY(task_id, activity_key)
    );
    CREATE TABLE IF NOT EXISTS workbench_goal_context_receipts (
      task_id TEXT NOT NULL REFERENCES workbench_goals(task_id),
      activity_key TEXT NOT NULL, attempt INTEGER NOT NULL, receipt TEXT NOT NULL,
      PRIMARY KEY(task_id, activity_key, attempt)
    );
    CREATE TABLE IF NOT EXISTS workbench_goal_results (
      task_id TEXT PRIMARY KEY REFERENCES workbench_goals(task_id), result_id TEXT NOT NULL,
      text TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS workbench_goal_versions (
      version_id TEXT PRIMARY KEY, snapshot TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS workbench_goal_rounds (
      task_id TEXT NOT NULL REFERENCES workbench_goals(task_id), round_id TEXT NOT NULL,
      snapshot TEXT NOT NULL, PRIMARY KEY(task_id, round_id)
    );`);

  const learning = openRoleMemoryLearningStore(database);
  const readMemoryRevision = openRoleMemoryRevisions(database);
  const chat = createProjectChat(openProjectChatStore(database));

  function transaction<Value>(action: () => Value) {
    database.exec("BEGIN IMMEDIATE");
    try {
      const value = action();
      database.exec("COMMIT");
      return value;
    } catch (cause) {
      database.exec("ROLLBACK");
      throw cause;
    }
  }
  function get(taskId: string): GoalState {
    const row = database
      .prepare(`SELECT snapshot FROM workbench_goals g WHERE task_id = ?
        AND NOT EXISTS (SELECT 1 FROM workbench_tombstones d
          WHERE (d.kind = 'goal' AND d.id = g.task_id) OR (d.kind = 'project' AND d.id = g.project_id))`)
      .get(taskId) as { snapshot: string } | undefined;
    if (!row)
      throw new GoalError({
        status: 404,
        code: "not_found",
        message: "The goal was not found in this project.",
      });
    return JSON.parse(row.snapshot) as GoalState;
  }
  function write(state: GoalState) {
    database
      .prepare(
        "UPDATE workbench_goals SET snapshot = ?, goal = COALESCE(?, goal) WHERE task_id = ?",
      )
      .run(JSON.stringify(state), state.draft?.goal ?? null, state.taskId);
    return state;
  }
  function context(projectId: string) {
    const project = database
      .prepare("SELECT team_id, work_directory FROM workbench_projects WHERE id = ?")
      .get(projectId) as { team_id: string | null; work_directory: string | null } | undefined;
    if (!project || isWorkbenchHidden(database, "project", projectId))
      throw new GoalError({
        status: 404,
        code: "not_found",
        message: "The project was not found.",
      });
    if (!project.team_id)
      throw new GoalError({
        status: 422,
        code: "project_unbound",
        message: "请先为项目选择团队，再向根节点提交目标。",
      });
    const row = database
      .prepare(
        "SELECT revision, snapshot FROM workbench_organization_revisions WHERE team_id = ? ORDER BY revision DESC LIMIT 1",
      )
      .get(project.team_id) as { revision: number; snapshot: string } | undefined;
    if (!row)
      throw new GoalError({
        status: 422,
        code: "organization_missing",
        message:
          "Save the team's organization and agent bindings, then retry in this conversation.",
      });
    const stored = decodeOrganization(JSON.parse(row.snapshot));
    return {
      project: project.work_directory,
      teamId: project.team_id,
      revision: row.revision,
      organization: stored.organization,
    };
  }
  function saveActivity(taskId: string, key: string, state: GoalActivity) {
    database
      .prepare(
        "INSERT INTO workbench_goal_activities VALUES (?, ?, ?) ON CONFLICT(task_id,activity_key) DO UPDATE SET snapshot = excluded.snapshot",
      )
      .run(taskId, key, JSON.stringify(state));
  }
  function planSnapshot(
    state: GoalState,
    context: GoalContext | undefined,
    plannedSteps: readonly WorkbenchGoalPlan["steps"][number][] = state.steps,
    plannedMaterials?: readonly string[] | undefined,
  ) {
    const { goal, reviewRequirements } = state;
    const materials =
      plannedMaterials === undefined
        ? state.planMaterials?.length
          ? state.planMaterials
          : state.draft && state.materialIds?.length
            ? state.materialIds
            : undefined
        : plannedMaterials.length
          ? plannedMaterials
          : undefined;
    const steps: WorkbenchGoalPlan["steps"] = plannedSteps.map(
      ({ id, nodeId, input, dependsOn, expectedOutput, taskType, reviewRuleIds, reviewRules }) => ({
        id,
        nodeId,
        input,
        dependsOn,
        expectedOutput,
        taskType,
        ...(reviewRuleIds !== undefined && { reviewRuleIds }),
        ...(reviewRules !== undefined && { reviewRules }),
      }),
    );
    return JSON.stringify({
      goal,
      context,
      steps,
      reviewRequirements,
      ...(materials && { materials }),
    });
  }
  function leafActivity(
    taskId: string,
    stepId: string,
    attempt: number,
    clarificationRound?: number,
    planVersionId?: string,
  ) {
    const prefix = `leaf/${stepId}/${attempt}/`;
    const rows = database
      .prepare(
        `SELECT activity_key, snapshot FROM workbench_goal_activities
         WHERE task_id = ? AND activity_key >= ? AND activity_key < ?
         ORDER BY rowid DESC`,
      )
      .iterate(taskId, prefix, `${prefix.slice(0, -1)}0`);
    for (const row of rows as Iterable<{ activity_key: string; snapshot: string }>) {
      const match = /^(?:([0-9]+)(?:-evidence)?\/)?[^/]+$/.exec(
        row.activity_key.slice(prefix.length),
      );
      if (
        match &&
        (clarificationRound === undefined || Number(match[1] ?? 0) === clarificationRound)
      ) {
        const activity = JSON.parse(row.snapshot) as GoalActivity;
        if (planVersionId === undefined || activity.planVersionId === planVersionId)
          return { key: row.activity_key, activity };
      }
    }
    return undefined;
  }
  function leafDelivery(task: GoalState, stepId: string, attempt: number) {
    const saved = leafActivity(task.taskId, stepId, attempt);
    if (!saved) return;
    const { registeredHandoff, output } = saved.activity;
    if (registeredHandoff) {
      const delivery = leafOutput(output);
      return delivery && { ...delivery, handoff: registeredHandoff };
    }
    const step = task.steps.find((step) => step.id === stepId);
    if (step?.attempt === attempt && step.status === "succeeded") return step;
  }
  return {
    get,
    hasGoalNotice: chat.hasGoalNotice,
    recordGoalNotice: chat.recordGoalNotice,
    recordAdjustment: chat.recordAdjustment,
    context,
    roleMemory(projectId: string, teamId: string, nodeId: string, revision?: number) {
      if (revision === 0) return;
      const memory = readMemoryRevision(teamId, nodeId, revision);
      if (revision !== undefined || !memory) return memory;
      try {
        const live = context(projectId);
        if (
          live.teamId === teamId &&
          live.organization.nodes.some(
            (node) => node.id === nodeId && node.assignee?.kind === "agent",
          )
        )
          return memory;
      } catch (error) {
        if (
          !isGoalError(error) ||
          !["project_unbound", "organization_missing"].includes(error.code)
        )
          throw error;
      }
      return undefined;
    },
    pinPlanCandidate(
      state: GoalState,
      context: GoalContext,
      steps: readonly WorkbenchGoalPlan["steps"][number][],
      materialIds: readonly string[] | undefined,
    ) {
      const snapshot = planSnapshot(state, context, steps, materialIds);
      const versionId = `goal-plan/${goalKey(snapshot)}`;
      database
        .prepare(
          "INSERT INTO workbench_goal_versions VALUES (?, ?) ON CONFLICT(version_id) DO NOTHING",
        )
        .run(versionId, snapshot);
      return versionId;
    },
    pinPlan(state: GoalState, context: GoalContext) {
      const snapshot = planSnapshot(state, context);
      const versionId = `goal-plan/${goalKey(snapshot)}`;
      database
        .prepare(
          "INSERT INTO workbench_goal_versions VALUES (?, ?) ON CONFLICT(version_id) DO NOTHING",
        )
        .run(versionId, snapshot);
      if (!state.execution)
        throw new GoalError({
          status: 409,
          code: "unversioned_goal",
          message:
            "This goal has no pinned executor identity. It cannot resume under the current implementation.",
        });
      state.execution = { ...state.execution, workflowVersionId: versionId };
      return versionId;
    },
    pinnedPlan(state: GoalState, versionId = state.execution?.workflowVersionId) {
      if (!state.planSaved || !versionId) return undefined;
      if (
        versionId !== state.execution?.workflowVersionId &&
        versionId !== state.taskReplan?.preview?.planVersionId &&
        !state.rounds?.some((round) => round.planVersionId === versionId) &&
        !state.messages.some(({ adjustment }) => {
          const revised = adjustment?.outcome?.resultingPlanVersionId;
          return (
            revised && (versionId === revised || versionId === adjustment.request.planVersionId)
          );
        })
      )
        return undefined;
      const row = database
        .prepare("SELECT snapshot FROM workbench_goal_versions WHERE version_id = ?")
        .get(versionId) as { snapshot: string } | undefined;
      if (!row || versionId !== `goal-plan/${goalKey(row.snapshot)}`) return undefined;
      const { context, steps, reviewRequirements, materials } = JSON.parse(row.snapshot) as {
        context: GoalContext;
        steps: WorkbenchGoalPlan["steps"];
        reviewRequirements?: WorkbenchGoalReviewRequirements;
        materials?: readonly string[];
      };
      return {
        versionId,
        organizationRevision: context.revision,
        steps,
        ...(reviewRequirements && { reviewRequirements }),
        ...(materials && { materialIds: materials }),
      };
    },
    verifyPlan(state: GoalState) {
      const versionId = state.execution?.workflowVersionId;
      const row = database
        .prepare("SELECT snapshot FROM workbench_goal_versions WHERE version_id = ?")
        .get(versionId ?? "") as { snapshot: string } | undefined;
      if (
        !row ||
        versionId !== `goal-plan/${goalKey(row.snapshot)}` ||
        row.snapshot !== planSnapshot(state, state.executionContext)
      )
        throw new GoalError({
          status: 409,
          code: "plan_version_mismatch",
          message:
            "The exact immutable goal plan is unavailable or does not match. Restore its version before resuming.",
        });
    },
    byRequest(projectId: string, requestId: string) {
      const row = database
        .prepare("SELECT task_id FROM workbench_goals WHERE project_id = ? AND request_id = ?")
        .get(projectId, requestId) as { task_id: string } | undefined;
      return row ? get(row.task_id) : undefined;
    },
    create(
      projectId: string,
      actor: string,
      input: typeof SubmitWorkbenchGoal.Type,
      authorize: (state: GoalState) => void,
      draft?: WorkbenchGoalDraft,
    ) {
      return transaction(() => {
        const existing = database
          .prepare(
            "SELECT task_id, goal FROM workbench_goals WHERE project_id = ? AND request_id = ?",
          )
          .get(projectId, input.requestId) as { task_id: string; goal: string } | undefined;
        if (existing) {
          const task = get(existing.task_id);
          authorize(task);
          if (draft || task.draft) {
            if (!draft || !task.draft || task.actor !== actor)
              throw new GoalError({
                status: 409,
                code: "idempotency_conflict",
                message: "This requestId already belongs to a different goal.",
              });
            return task;
          }
          if (
            existing.goal !== input.goal ||
            task.actor !== actor ||
            JSON.stringify(
              task.conversation?.find((entry) => entry.id === "goal")?.materialIds ?? [],
            ) !== JSON.stringify(input.materialIds ?? []) ||
            !sameGoalReviewRequirements(
              task.conversation?.find((entry) => entry.id === "goal")?.reviewRequirements,
              input.reviewRequirements,
            )
          )
            throw new GoalError({
              status: 409,
              code: "idempotency_conflict",
              message: "This requestId already belongs to a different goal.",
            });
          return task;
        }
        const project = database
          .prepare("SELECT id FROM workbench_projects WHERE id = ?")
          .get(projectId);
        if (!project || isWorkbenchHidden(database, "project", projectId))
          throw new GoalError({
            status: 404,
            code: "not_found",
            message: "The project was not found.",
          });
        const taskId = goalTaskId(projectId, input.requestId);
        const key = `workbench-goal/${taskId}`;
        const state: GoalState = {
          taskId,
          projectId,
          actor,
          execution: { executorName: GOAL_EXECUTOR_NAME, executorVersion: GOAL_EXECUTOR_VERSION },
          // A draft registers its run intent when the user first asks for a preview.
          ...(draft
            ? { draft }
            : { runIntents: { [key]: { key, taskId, projectId, ownerId: actor } } }),
          goal: input.goal,
          ...(input.materialIds?.length ? { materialIds: input.materialIds } : {}),
          ...(input.reviewRequirements && { reviewRequirements: input.reviewRequirements }),
          status: draft ? "draft" : "queued",
          message: draft ? "草稿已创建。" : "Goal accepted.",
          result: null,
          steps: [],
          round: 0,
          revision: 0,
          planSaved: false,
          messages: [],
          conversation: [
            {
              id: "goal",
              role: "user",
              text: input.goal,
              actorId: actor,
              ...(input.materialIds?.length ? { materialIds: input.materialIds } : {}),
              ...(input.reviewRequirements && { reviewRequirements: input.reviewRequirements }),
            },
          ],
        };
        authorize(state);
        database
          .prepare("INSERT INTO workbench_goals VALUES (?, ?, ?, ?, ?)")
          .run(
            state.taskId,
            projectId,
            input.requestId,
            draft?.goal ?? input.goal,
            JSON.stringify(state),
          );
        chat.recordGoalChange(undefined, state);
        return state;
      });
    },
    mutate(taskId: string, change: (state: GoalState) => void) {
      return transaction(() => {
        const state = get(taskId);
        const previous = { ...state };
        change(state);
        chat.recordGoalChange(previous, state, !state.goalBlocker?.notice);
        return write(state);
      });
    },
    pending() {
      return (
        database
          .prepare(
            `SELECT g.task_id FROM workbench_goals g
             LEFT JOIN workbench_review_tasks r ON r.task_id = g.task_id
             WHERE NOT EXISTS (SELECT 1 FROM workbench_tombstones d
               WHERE (d.kind = 'goal' AND d.id = g.task_id) OR (d.kind = 'project' AND d.id = g.project_id))
               AND json_extract(snapshot, '$.status') != 'cancelled'
               AND (json_extract(snapshot, '$.status') NOT IN ('completed', 'failed', 'waiting_input', 'draft', 'awaiting_start', 'replanning')
                 OR (json_extract(snapshot, '$.status') IN ('failed', 'waiting_input')
                     AND r.version > COALESCE(json_extract(snapshot, '$.reviewVersion'), 0))
                 OR (json_extract(snapshot, '$.status') = 'replanning'
                     AND json_type(snapshot, '$.taskReplan.confirmation') IS NOT NULL
                     AND json_extract(snapshot, '$.taskReplan.confirmation.launch') != 'failed')
                 OR (json_extract(snapshot, '$.status') = 'replanning'
                     AND json_type(snapshot, '$.taskReplan.confirmation') IS NULL
                     AND json_extract(snapshot, '$.taskReplan.preview.status') = 'planning')
                 OR json_type(snapshot, '$.goalBlocker.notice') IS NOT NULL
                 OR EXISTS (SELECT 1 FROM json_each(snapshot, '$.messages') AS message
                            WHERE json_extract(message.value, '$.handled') = 0
                              AND message.key >= CASE WHEN json_extract(snapshot, '$.status') = 'failed'
                                THEN COALESCE(json_extract(snapshot, '$.failedRun.messageCount'), 0)
                                ELSE 0 END))`,
          )
          .all() as Array<{ task_id: string }>
      ).map((row) => row.task_id);
    },
    pendingTaskReplanStops() {
      return (
        database
          .prepare(
            `SELECT g.task_id FROM workbench_goals g
             WHERE NOT EXISTS (SELECT 1 FROM workbench_tombstones d
               WHERE (d.kind = 'goal' AND d.id = g.task_id) OR (d.kind = 'project' AND d.id = g.project_id))
               AND (json_extract(snapshot, '$.taskReplan.pause') = 'pausing'
                 OR json_extract(snapshot, '$.taskReplan.confirmation.launch') = 'stopping')`,
          )
          .all() as Array<{ task_id: string }>
      ).map((row) => row.task_id);
    },
    saveContextReceipt(
      taskId: string,
      key: string,
      attempt: number,
      receipt: WorkbenchContextReceipt,
    ) {
      database
        .prepare(`INSERT INTO workbench_goal_context_receipts VALUES (?, ?, ?, ?)
          ON CONFLICT(task_id, activity_key, attempt) DO UPDATE SET receipt = excluded.receipt`)
        .run(taskId, key, attempt, JSON.stringify(receipt));
    },
    failContextReceipt(
      taskId: string,
      key: string,
      attempt: number,
      failure: NonNullable<WorkbenchContextReceipt["failure"]>,
    ) {
      database
        .prepare(`UPDATE workbench_goal_context_receipts
          SET receipt = json_set(receipt, '$.failure', ?) WHERE task_id = ? AND activity_key = ? AND attempt = ?`)
        .run(failure, taskId, key, attempt);
    },
    recordContextUsage(
      taskId: string,
      key: string,
      attempt: number,
      usage: NonNullable<WorkbenchContextReceipt["usage"]>,
    ) {
      database
        .prepare(`UPDATE workbench_goal_context_receipts
          SET receipt = json_set(receipt, '$.usage', json(?)) WHERE task_id = ? AND activity_key = ? AND attempt = ?`)
        .run(JSON.stringify(usage), taskId, key, attempt);
    },
    hasFailedEvidenceBinding(taskId: string, stepId: string, attempt: number) {
      const prefix = `leaf/${stepId}/${attempt}/`;
      return (
        database
          .prepare(
            `SELECT 1 FROM workbench_goal_context_receipts
         WHERE task_id = ? AND activity_key >= ? AND activity_key < ?
           AND json_extract(receipt, '$.failure') = 'invalid_evidence' LIMIT 1`,
          )
          .get(taskId, prefix, `${prefix.slice(0, -1)}0`) !== undefined
      );
    },
    leafRoleMemory(taskId: string, stepId: string, attempt: number) {
      const prefix = `leaf/${stepId}/${attempt}/`;
      const rows = database
        .prepare(`SELECT json_extract(receipt, '$.roleMemory') AS memory
          FROM workbench_goal_context_receipts
          WHERE task_id = ? AND activity_key >= ? AND activity_key < ?
            AND memory IS NOT NULL ORDER BY rowid`)
        .all(taskId, prefix, `${prefix.slice(0, -1)}0`) as { memory: string }[];
      if (!rows.length) return undefined;
      const receipts = rows.map(
        ({ memory }) => JSON.parse(memory) as NonNullable<WorkbenchContextReceipt["roleMemory"]>,
      );
      return {
        revision: receipts[0]!.revision,
        entryIds: [...new Set(receipts.flatMap(({ entryIds }) => entryIds))],
      };
    },
    contextReceipts(taskId: string) {
      get(taskId);
      const rows = database
        .prepare(`SELECT activity_key, attempt, receipt FROM workbench_goal_context_receipts
          WHERE task_id = ? ORDER BY rowid`)
        .all(taskId) as Array<{ activity_key: string; attempt: number; receipt: string }>;
      return rows.map((row) => ({
        activityKey: row.activity_key,
        attempt: row.attempt,
        ...(JSON.parse(row.receipt) as WorkbenchContextReceipt),
      }));
    },
    activity(taskId: string, key: string): GoalActivity {
      const row = database
        .prepare(
          "SELECT snapshot FROM workbench_goal_activities WHERE task_id = ? AND activity_key = ?",
        )
        .get(taskId, key) as { snapshot: string } | undefined;
      return row ? (JSON.parse(row.snapshot) as GoalActivity) : { attempt: 1 };
    },
    leafActivity,
    leafDelivery,
    saveLeafDelivery(taskId: string, step: GoalState["steps"][number]) {
      const saved = leafActivity(taskId, step.id, step.attempt);
      if (!saved || saved.activity.registeredHandoff || !step.handoff) return;
      const delivery = leafOutput(saved.activity.output);
      if (!delivery || delivery.output !== step.output) return;
      saveActivity(taskId, saved.key, { ...saved.activity, registeredHandoff: step.handoff });
    },
    saveActivity,
    roundSnapshot(taskId: string, roundId: string): WorkbenchGoalRoundSnapshot | undefined {
      const row = database
        .prepare("SELECT snapshot FROM workbench_goal_rounds WHERE task_id = ? AND round_id = ?")
        .get(taskId, roundId) as { snapshot: string } | undefined;
      return row ? (JSON.parse(row.snapshot) as WorkbenchGoalRoundSnapshot) : undefined;
    },
    saveRoundSnapshot(taskId: string, roundId: string, snapshot: WorkbenchGoalRoundSnapshot) {
      database
        .prepare(
          "INSERT INTO workbench_goal_rounds VALUES (?, ?, ?) ON CONFLICT(task_id, round_id) DO NOTHING",
        )
        .run(taskId, roundId, JSON.stringify(snapshot));
    },
    roundActivity(taskId: string, key: string) {
      const row = database
        .prepare(
          "SELECT snapshot FROM workbench_goal_activities WHERE task_id = ? AND activity_key = ?",
        )
        .get(taskId, key) as { snapshot: string } | undefined;
      return row ? { key, activity: JSON.parse(row.snapshot) as GoalActivity } : undefined;
    },
    persistActivity(
      taskId: string,
      key: string,
      activity: GoalActivity,
      rootThread?: string,
      runKey?: string,
    ) {
      return transaction(() => {
        const state = get(taskId);
        if (runKey !== undefined && !pendingFollowup(state, runKey)) return false;
        saveActivity(taskId, key, activity);
        if (rootThread !== undefined) write({ ...state, rootThread });
        return true;
      });
    },
    complete(
      taskId: string,
      prepare: (state: GoalState) => {
        readonly resultId: string;
        readonly replace: boolean;
        readonly events: readonly RoleMemorySourceEvent[];
      },
    ) {
      return transaction(() => {
        const state = get(taskId);
        if (state.status === "cancelled" || state.result || !state.pendingResult) return [];
        const { resultId, replace, events } = prepare(state);
        const previous = { ...state };
        const { text, actorId } = state.pendingResult;
        database
          .prepare(`INSERT INTO workbench_goal_results VALUES (?, ?, ?)
          ON CONFLICT(task_id) DO UPDATE SET result_id = excluded.result_id, text = excluded.text
          WHERE ? = 1`)
          .run(taskId, resultId, text, replace ? 1 : 0);
        const saved = database
          .prepare("SELECT result_id, text FROM workbench_goal_results WHERE task_id = ?")
          .get(taskId) as { result_id: string; text: string };
        // An existing result may have won the insert while its history remains on the goal.
        const landed = saved.result_id === resultId;
        const carried = landed
          ? undefined
          : state.conversation?.find(({ id }) => id === saved.result_id)?.resultProvenance;
        const planVersionId =
          landed && state.execution?.workflowVersionId
            ? state.execution.workflowVersionId
            : carried?.planVersionId;
        const attempts = landed
          ? state.steps
              .filter((step) => step.status === "succeeded")
              .map(({ id, attempt }) => ({ stepId: id, attempt }))
          : carried?.attempts;
        const result = {
          id: saved.result_id,
          text: saved.text,
          ...(planVersionId && { planVersionId }),
          ...(attempts && { attempts }),
        };
        state.result = result;
        delete state.pendingResult;
        delete state.retryDelivery;
        state.message = result.text;
        state.status = "completed";
        recordGoalMessage(state, {
          id: result.id,
          role: "assistant",
          text: result.text,
          actorId,
          ...((planVersionId || attempts) && {
            resultProvenance: {
              ...(planVersionId && { planVersionId }),
              ...(attempts && { attempts }),
            },
          }),
        });
        chat.recordGoalChange(previous, state);
        write(state);
        return events.map((event) => {
          learning.enqueue(event);
          return event.source.id;
        });
      });
    },
  };
}

export class GoalPersistence extends Context.Service<
  GoalPersistence,
  {
    readonly store: ReturnType<typeof openGoalStore>;
    readonly review: ReturnType<typeof createGoalReviews>;
  }
>()("t3/workbench/WorkbenchGoalStore/GoalPersistence") {}

export const layerPersistence = Layer.effect(
  GoalPersistence,
  Effect.gen(function* () {
    const { database } = yield* GoalDatabase;
    const localReviewerId = yield* LocalWorkbenchUser.LocalWorkbenchUser;
    return yield* Effect.try({
      try: () => {
        const store = openGoalStore(database);
        const reviewStore = createWorkbenchReviewSqliteStore(database, {
          busyTimeoutMs: 0,
          joinTransaction: true,
        });
        const review = createGoalReviews(reviewStore, localReviewerId);
        return { store, review };
      },
      catch: storageFailure,
    });
  }),
);
