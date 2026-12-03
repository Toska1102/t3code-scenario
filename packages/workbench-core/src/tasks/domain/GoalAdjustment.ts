import { downstreamStepIds, type WorkbenchTaskReviewState } from "../workbenchReview.ts";

export interface GoalAdjustmentRequest {
  readonly requestId: string;
  readonly action: "retry" | "redo" | "replan";
  readonly stepId: string;
  readonly attempt: number;
  readonly nodeId: string;
  readonly planVersionId: string;
  readonly text: string;
  readonly clarifies?: string | undefined;
}

export interface GoalAdjustment {
  readonly request: GoalAdjustmentRequest;
  readonly scope: ReturnType<typeof goalAdjustmentScope>;
  outcome?: {
    readonly kind: "confirmed" | "clarification" | "failed";
    readonly message: string;
    readonly resultingPlanVersionId?: string;
    /** The attempt that executes the confirmed command; older records imply `request.attempt + 1`. */
    readonly attempt?: number;
  };
}

type AdjustmentStep = {
  readonly id: string;
  readonly nodeId: string;
  readonly attempt: number;
  readonly status?: string;
};
type StepPlan = { readonly input: string; readonly expectedOutput: string };

export type GoalAdjustmentDecision = {
  readonly decision: "confirm" | "clarify" | "failed";
  readonly message: string;
  readonly replacement?: StepPlan | undefined;
};

export function adjustmentConversation(
  adjustment: GoalAdjustment,
  find: (requestId: string) => GoalAdjustment | undefined,
) {
  const conversation = [];
  for (let entry: GoalAdjustment | undefined = adjustment; entry;) {
    conversation.push({
      intent: entry.request.text,
      ...(entry.outcome?.kind === "clarification" && { question: entry.outcome.message }),
    });
    entry = entry.request.clarifies ? find(entry.request.clarifies) : undefined;
  }
  return conversation.reverse();
}

export function goalDeliveryIdentity(
  taskId: string,
  messages: readonly { readonly requestId: string; readonly adjustment?: GoalAdjustment }[],
  requestKey: (requestId: string) => string,
) {
  const confirmation = messages.findLast(
    (entry) => entry.adjustment?.outcome?.kind === "confirmed",
  );
  const baseId = `goal-result-${taskId}`;
  return confirmation
    ? { resultId: `${baseId}-${requestKey(confirmation.requestId)}`, replace: true }
    : { resultId: baseId, replace: false };
}

export function failedGoalAdjustment(message: string) {
  return { kind: "failed", message } as const;
}

export function decideGoalAdjustment(
  adjustment: GoalAdjustment,
  target: StepPlan,
  decision: GoalAdjustmentDecision,
): { outcome: NonNullable<GoalAdjustment["outcome"]>; replacement?: StepPlan } {
  if (decision.decision === "failed") return { outcome: failedGoalAdjustment(decision.message) };
  if (decision.decision === "clarify")
    return { outcome: { kind: "clarification", message: decision.message } };
  const outcome = { kind: "confirmed", message: decision.message } as const;
  if (adjustment.request.action !== "replan") return { outcome };
  const { replacement } = decision;
  if (
    !replacement?.input.trim() ||
    !replacement.expectedOutput.trim() ||
    (replacement.input === target.input && replacement.expectedOutput === target.expectedOutput)
  )
    return { outcome: failedGoalAdjustment("The root role did not supply a changed step plan.") };
  return { outcome, replacement };
}

export function currentAdjustmentStep<Step extends AdjustmentStep>(
  request: GoalAdjustmentRequest,
  goal: {
    readonly execution?: { readonly workflowVersionId?: string | undefined } | undefined;
    readonly steps: readonly Step[];
  },
  reviewed: WorkbenchTaskReviewState | undefined,
) {
  if (
    goal.execution?.workflowVersionId !== request.planVersionId ||
    reviewed?.stepRuns[request.stepId]?.attempt !== request.attempt
  )
    return undefined;
  return goal.steps.find(
    (step) =>
      step.id === request.stepId &&
      step.nodeId === request.nodeId &&
      step.attempt === request.attempt,
  );
}

export function answersAdjustmentQuestion(
  input: GoalAdjustmentRequest,
  previous: GoalAdjustment | undefined,
) {
  if (!previous || previous.outcome?.kind !== "clarification") return false;
  const { request } = previous;
  return (
    request.requestId === input.clarifies &&
    request.stepId === input.stepId &&
    request.attempt === input.attempt &&
    request.nodeId === input.nodeId &&
    request.planVersionId === input.planVersionId &&
    request.action === input.action
  );
}

export function goalAdjustmentScope(
  request: GoalAdjustmentRequest,
  reviewed: WorkbenchTaskReviewState,
) {
  const { requestId, action, nodeId, planVersionId, stepId } = request;
  return {
    requestId,
    action,
    nodeId,
    planVersionId,
    affectedStepIds: [stepId, ...downstreamStepIds(reviewed.task.steps, stepId)],
  };
}

/** Steps that already ran their current attempt; steps never dispatched keep their attempt. */
export function dispatchedAdjustmentSteps(
  affectedStepIds: readonly string[],
  steps: readonly AdjustmentStep[],
  reviewed: WorkbenchTaskReviewState,
) {
  return affectedStepIds.filter((id) => {
    const run = reviewed.stepRuns[id];
    const step = steps.find((item) => item.id === id);
    if (!step) return run?.status !== "pending";
    return run?.attempt === step.attempt && step.status !== "pending";
  });
}

export function confirmedAdjustmentAttempt({ request, outcome }: GoalAdjustment) {
  if (outcome?.kind !== "confirmed") return undefined;
  return outcome.attempt ?? request.attempt + 1;
}

export function adjustmentProgress(
  adjustment: GoalAdjustment,
  step: { readonly attempt: number; readonly status: string } | undefined,
) {
  if (!adjustment.outcome)
    return { attempt: adjustment.request.attempt, status: "queued" as const };
  const attempt = confirmedAdjustmentAttempt(adjustment);
  if (attempt === undefined || !step) return undefined;
  if (step.attempt < attempt || (step.attempt === attempt && step.status === "pending"))
    return { attempt, status: "confirmed" as const };
  if (step.attempt === attempt && step.status === "running")
    return { attempt, status: "dispatched" as const };
  return undefined;
}
