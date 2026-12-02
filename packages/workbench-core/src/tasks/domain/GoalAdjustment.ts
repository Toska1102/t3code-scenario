import { downstreamStepIds, type WorkbenchTaskReviewState } from "../workbenchReview.ts";

export interface GoalAdjustmentRequest {
  readonly requestId: string;
  readonly action: "redo" | "replan";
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
  };
}

type AdjustmentStep = { readonly id: string; readonly nodeId: string; readonly attempt: number };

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
    affectedStepIds: [stepId, ...downstreamStepIds(reviewed.task, stepId)],
  };
}
