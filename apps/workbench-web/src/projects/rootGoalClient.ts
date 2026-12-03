import { workbenchFetch } from "../http";
import { readResponse } from "./productClient";
import {
  WorkbenchGoalExecution,
  WorkbenchGoalReviewRequirements,
  WorkbenchPinnedGoalPlan,
  WorkbenchGoalSnapshot,
  WorkbenchTaskReplan,
  type RequestWorkbenchGoalAdjustment,
  type RequestWorkbenchTaskChange,
  type CancelWorkbenchTaskChange,
  type ConfirmWorkbenchTaskChange,
  type SendWorkbenchDirectGoalMessage,
  type SubmitWorkbenchGoal,
  type StartWorkbenchGoal,
  WorkbenchGoalDraft,
  type WorkbenchGoalEvidenceRead,
  type WorkbenchGoalEvidenceReference,
  type ReadWorkbenchGoalEvidence,
  type WorkbenchGoalMessage,
  type TaskDetailSnapshot,
  type WorkbenchGoalStepActivity,
  type WorkbenchGoalStepHistoryPage,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { readTaskDetailSnapshot, readTaskHistory } from "../workbench/task-detail/httpAdapter";
import type { ChatMessage } from "../workbench/task-detail/conversations";

const isExecution = Schema.is(WorkbenchGoalExecution);
const isReviewRequirements = Schema.is(WorkbenchGoalReviewRequirements);
const isAdjustmentQuestion = Schema.is(WorkbenchGoalSnapshot.fields.adjustmentQuestion);
const isLaunchProgress = Schema.is(WorkbenchGoalSnapshot.fields.launchProgress);
const isReplanProgress = Schema.is(WorkbenchGoalSnapshot.fields.replanProgress);
const isRounds = Schema.is(WorkbenchGoalSnapshot.fields.rounds);
const isAdjustmentProgress = Schema.is(WorkbenchGoalSnapshot.fields.adjustmentProgress);
const isDraft = Schema.is(WorkbenchGoalDraft);
const isStartConfirmation = Schema.is(WorkbenchGoalSnapshot.fields.startConfirmation);
const isTaskReplan = Schema.is(WorkbenchTaskReplan);
const isSignOffs = Schema.is(WorkbenchGoalSnapshot.fields.roundSignOffs);
const isRoundHistory = Schema.is(WorkbenchGoalSnapshot.fields.roundHistory);

const decodePlan = Schema.decodeUnknownSync(WorkbenchPinnedGoalPlan);

export interface RootGoalSnapshot {
  taskId: string;
  teamId?: string;
  rootRoleName?: string;
  goal: string;
  detail?: TaskDetailSnapshot;
  execution?: typeof WorkbenchGoalExecution.Type;
  status: string;
  message: unknown;
  result: unknown;
  steps: Record<string, unknown>[];
  materialIds?: readonly string[];
  reviewRequirements?: WorkbenchGoalReviewRequirements;
  canEditReviewRequirements?: boolean;
  replyPending?: boolean;
  adjustmentPending?: boolean;
  taskReplan?: typeof WorkbenchGoalSnapshot.Type.taskReplan;
  replanProgress?: typeof WorkbenchGoalSnapshot.Type.replanProgress;
  rounds?: typeof WorkbenchGoalSnapshot.Type.rounds;
  adjustmentProgress?: typeof WorkbenchGoalSnapshot.Type.adjustmentProgress;
  launchProgress?: typeof WorkbenchGoalSnapshot.Type.launchProgress;
  originalPlanVersionId?: string;
  adjustmentQuestion?: typeof WorkbenchGoalSnapshot.Type.adjustmentQuestion;
  directAnswer?: true;
  conversation?: readonly WorkbenchGoalMessage[];
  draft?: WorkbenchGoalDraft;
  startConfirmation?: typeof WorkbenchGoalSnapshot.Type.startConfirmation;
  /** An ended round reconstructed from a pre-archive record. */
  roundHistory?: "legacy" | "reconstructed";
  roundSignOffs?: typeof WorkbenchGoalSnapshot.Type.roundSignOffs;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function projectPath(projectId: string) {
  return `/api/workbench/projects/${encodeURIComponent(projectId)}/goals`;
}

function taskPath(projectId: string, taskId: string) {
  return `${projectPath(projectId)}/${encodeURIComponent(taskId)}`;
}

async function post(path: string, body: object, signal?: AbortSignal) {
  return workbenchFetch(path, {
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
}

function decodeGoalSnapshot(result: unknown, taskId: string): RootGoalSnapshot {
  if (
    !isRecord(result) ||
    result.taskId !== taskId ||
    typeof result.goal !== "string" ||
    typeof result.status !== "string" ||
    !Array.isArray(result.steps) ||
    !result.steps.every(isRecord) ||
    !("message" in result) ||
    !("result" in result)
  )
    throw new Error("任务数据不完整或不属于当前任务，请重新读取。");
  return {
    taskId: result.taskId,
    ...(typeof result.teamId === "string" && { teamId: result.teamId }),
    ...(typeof result.rootRoleName === "string" && { rootRoleName: result.rootRoleName }),
    goal: result.goal,
    ...(result.detail !== undefined && { detail: readTaskDetailSnapshot(result.detail, taskId) }),
    status: result.status,
    message: result.message,
    result: result.result,
    steps: result.steps,
    ...(isExecution(result.execution) ? { execution: result.execution } : {}),
    ...(Array.isArray(result.materialIds) &&
    result.materialIds.every((id) => typeof id === "string")
      ? { materialIds: result.materialIds as string[] }
      : {}),
    ...(result.canEditReviewRequirements === true && { canEditReviewRequirements: true }),
    ...(isReviewRequirements(result.reviewRequirements) && {
      reviewRequirements: result.reviewRequirements,
    }),
    ...(result.replyPending === true && { replyPending: true }),
    ...(result.adjustmentPending === true && { adjustmentPending: true }),
    ...(result.taskReplan !== undefined &&
      isTaskReplan(result.taskReplan) && { taskReplan: result.taskReplan }),
    ...(result.launchProgress !== undefined &&
      isLaunchProgress(result.launchProgress) && { launchProgress: result.launchProgress }),
    ...(result.replanProgress !== undefined &&
      isReplanProgress(result.replanProgress) && { replanProgress: result.replanProgress }),
    ...(result.rounds !== undefined && isRounds(result.rounds) && { rounds: result.rounds }),
    ...(result.adjustmentProgress !== undefined &&
      isAdjustmentProgress(result.adjustmentProgress) && {
        adjustmentProgress: result.adjustmentProgress,
      }),
    ...(typeof result.originalPlanVersionId === "string" && {
      originalPlanVersionId: result.originalPlanVersionId,
    }),
    ...(isAdjustmentQuestion(result.adjustmentQuestion) && {
      adjustmentQuestion: result.adjustmentQuestion,
    }),
    ...(result.directAnswer === true && { directAnswer: true }),
    ...(isDraft(result.draft) && { draft: result.draft }),
    ...(isStartConfirmation(result.startConfirmation) && {
      startConfirmation: result.startConfirmation,
    }),
    ...(isRoundHistory(result.roundHistory) &&
      result.roundHistory !== undefined && { roundHistory: result.roundHistory }),
    ...(isSignOffs(result.roundSignOffs) &&
      result.roundSignOffs !== undefined && { roundSignOffs: result.roundSignOffs }),
    ...(Array.isArray(result.conversation) &&
    result.conversation.every(
      (entry: unknown) =>
        isRecord(entry) &&
        typeof entry.id === "string" &&
        (entry.role === "user" || entry.role === "assistant") &&
        typeof entry.text === "string" &&
        typeof entry.actorId === "string" &&
        (entry.materialIds === undefined ||
          (Array.isArray(entry.materialIds) &&
            entry.materialIds.every((id) => typeof id === "string"))),
    )
      ? { conversation: result.conversation as WorkbenchGoalMessage[] }
      : {}),
  };
}

export const rootGoalClient = {
  async readEvidence(
    projectId: string,
    taskId: string,
    reference: WorkbenchGoalEvidenceReference,
    signal: AbortSignal,
    historical?: ReadWorkbenchGoalEvidence["historical"],
  ) {
    return readResponse<WorkbenchGoalEvidenceRead>(
      await post(`${taskPath(projectId, taskId)}/evidence/read`, { reference, historical }, signal),
    );
  },
  async adjust(projectId: string, taskId: string, input: RequestWorkbenchGoalAdjustment) {
    await readResponse(await post(`${taskPath(projectId, taskId)}/adjustments`, input));
  },
  async changeTask(projectId: string, taskId: string, input: RequestWorkbenchTaskChange) {
    await readResponse(await post(`${taskPath(projectId, taskId)}/task-changes`, input));
  },
  async confirmTaskChange(projectId: string, taskId: string, input: ConfirmWorkbenchTaskChange) {
    return readResponse<{
      taskId: string;
      requestId: string;
      planVersionId: string;
      launch: "stopping" | "starting" | "started" | "failed";
    }>(await post(`${taskPath(projectId, taskId)}/task-changes/confirm`, input));
  },
  async cancelTaskChange(projectId: string, taskId: string, input: CancelWorkbenchTaskChange) {
    await readResponse(await post(`${taskPath(projectId, taskId)}/task-changes/cancel`, input));
  },
  async retryDelivery(projectId: string, taskId: string) {
    await readResponse(await post(`${taskPath(projectId, taskId)}/result/retry`, {}));
  },
  async pinnedPlan(projectId: string, taskId: string, versionId: string, signal: AbortSignal) {
    const query = new URLSearchParams({ versionId });
    const value = await readResponse<unknown>(
      await workbenchFetch(`${taskPath(projectId, taskId)}/plan?${query}`, {
        credentials: "include",
        cache: "no-store",
        signal,
      }),
    );
    const plan = decodePlan(value);
    if (plan.versionId !== versionId) throw new Error("任务原版本已变化，请刷新任务。");
    return plan;
  },
  stepHistory(
    projectId: string,
    taskId: string,
    stepId: string,
    attempt: number,
    signal: AbortSignal,
    onPage: (messages: readonly ChatMessage[], page: WorkbenchGoalStepHistoryPage) => void,
    historicalAttempt?: number,
    round?: { readonly roundId: string; readonly attempt: number },
  ) {
    const query = round
      ? new URLSearchParams({
          round: round.roundId,
          historicalAttempt: String(round.attempt),
        })
      : new URLSearchParams({ expectedAttempt: String(attempt) });
    if (!round && historicalAttempt !== undefined)
      query.set("historicalAttempt", String(historicalAttempt));
    return readTaskHistory<WorkbenchGoalStepHistoryPage>(
      `${taskPath(projectId, taskId)}/steps/${encodeURIComponent(stepId)}/messages?${query}`,
      workbenchFetch,
      signal,
      onPage,
    );
  },
  async stepActivity(
    projectId: string,
    taskId: string,
    stepId: string,
    attempt: number,
    signal: AbortSignal,
    historicalAttempt?: number,
    round?: { readonly roundId: string; readonly attempt: number },
  ) {
    const query = round
      ? new URLSearchParams({
          round: round.roundId,
          historicalAttempt: String(round.attempt),
        })
      : new URLSearchParams({ expectedAttempt: String(attempt) });
    if (!round && historicalAttempt !== undefined)
      query.set("historicalAttempt", String(historicalAttempt));
    const value = await readResponse<WorkbenchGoalStepActivity>(
      await workbenchFetch(
        `${taskPath(projectId, taskId)}/steps/${encodeURIComponent(stepId)}/activity?${query}`,
        { credentials: "same-origin", cache: "no-store", signal },
      ),
    );
    if (
      value.stepId !== stepId ||
      value.attempt !== (round?.attempt ?? historicalAttempt ?? attempt) ||
      !Array.isArray(value.activities) ||
      typeof value.agentTrail?.available !== "boolean"
    )
      throw new Error("步骤活动已变化或数据不完整，请刷新任务。");
    return value;
  },
  async createDraft(projectId: string, requestId: string) {
    const result = await readResponse<{ taskId?: unknown }>(
      await post(`${projectPath(projectId)}/drafts`, { requestId, goal: "" }),
    );
    if (typeof result.taskId !== "string" || !result.taskId)
      throw new Error("草稿回执缺少任务编号。请重试以找回同一草稿。");
    return result.taskId;
  },
  async updateDraft(projectId: string, taskId: string, draft: WorkbenchGoalDraft) {
    await readResponse(await post(`${taskPath(projectId, taskId)}/draft`, draft));
  },
  async preview(projectId: string, taskId: string) {
    await readResponse(await post(`${taskPath(projectId, taskId)}/preview`, {}));
  },
  async start(projectId: string, taskId: string, input: StartWorkbenchGoal) {
    await readResponse(await post(`${taskPath(projectId, taskId)}/start`, input));
  },
  async create(projectId: string, input: typeof SubmitWorkbenchGoal.Type, signal: AbortSignal) {
    const result = await readResponse<unknown>(await post(projectPath(projectId), input, signal));
    if (!isRecord(result) || typeof result.taskId !== "string" || !result.taskId.trim())
      throw new Error("提交回执缺少任务编号。请重试以找回同一任务。");
    return result.taskId;
  },
  async read(projectId: string, taskId: string, signal: AbortSignal): Promise<RootGoalSnapshot> {
    const result = await readResponse<unknown>(
      await workbenchFetch(taskPath(projectId, taskId), {
        credentials: "same-origin",
        cache: "no-store",
        signal,
      }),
    );
    return decodeGoalSnapshot(result, taskId);
  },
  async round(
    projectId: string,
    taskId: string,
    roundId: string,
    signal: AbortSignal,
  ): Promise<RootGoalSnapshot> {
    const result = await readResponse<unknown>(
      await workbenchFetch(`${taskPath(projectId, taskId)}/rounds/${encodeURIComponent(roundId)}`, {
        credentials: "same-origin",
        cache: "no-store",
        signal,
      }),
    );
    return decodeGoalSnapshot(result, taskId);
  },
  async message(
    projectId: string,
    taskId: string,
    input: typeof SendWorkbenchDirectGoalMessage.Type,
    signal: AbortSignal,
  ) {
    const response = await post(`${taskPath(projectId, taskId)}/messages`, input, signal);
    if (!response.ok) await readResponse<unknown>(response);
  },
};
