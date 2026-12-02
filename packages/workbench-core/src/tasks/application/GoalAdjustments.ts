import { adjustmentChatMessage } from "../../projects/domain/ProjectChat.ts";
import {
  goalAdjustmentScope,
  type GoalAdjustment,
  type GoalAdjustmentRequest,
} from "../domain/GoalAdjustment.ts";
import type { WorkbenchTaskReviewState } from "../workbenchReview.ts";

type GoalAnchor = { readonly projectId: string; readonly taskId: string };
type StepPlan = { readonly input: string; readonly expectedOutput: string };
type RootDecision = {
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

export function createGoalAdjustments(ports: {
  appendChat: (message: ReturnType<typeof adjustmentChatMessage>) => void;
  redo: (taskId: string, affectedStepIds: readonly string[]) => void;
}) {
  function record(...input: Parameters<typeof adjustmentChatMessage>) {
    ports.appendChat(adjustmentChatMessage(...input));
  }
  function fail(anchor: GoalAnchor, adjustment: GoalAdjustment, message: string) {
    adjustment.outcome = { kind: "failed", message };
    record(anchor, adjustment, { id: "workbench" });
    return false;
  }
  return {
    fail,
    request(
      anchor: GoalAnchor,
      request: GoalAdjustmentRequest,
      actorId: string,
      reviewed: WorkbenchTaskReviewState,
    ): GoalAdjustment {
      const adjustment = { request, scope: goalAdjustmentScope(request, reviewed) };
      record(anchor, adjustment, { id: actorId });
      return adjustment;
    },
    resolve<Step extends StepPlan>(
      anchor: GoalAnchor,
      adjustment: GoalAdjustment,
      target: Step,
      decision: RootDecision,
      root: { id: string; name: string },
      replan: (step: Step, replacement: StepPlan) => string,
    ) {
      if (decision.decision === "failed") return fail(anchor, adjustment, decision.message);
      if (decision.decision === "clarify") {
        adjustment.outcome = { kind: "clarification", message: decision.message };
        record(anchor, adjustment, root);
        return false;
      }
      let resultingPlanVersionId: string | undefined;
      if (adjustment.request.action === "replan") {
        const { replacement } = decision;
        if (
          !replacement?.input.trim() ||
          !replacement.expectedOutput.trim() ||
          (replacement.input === target.input &&
            replacement.expectedOutput === target.expectedOutput)
        ) {
          return fail(anchor, adjustment, "The root role did not supply a changed step plan.");
        }
        resultingPlanVersionId = replan(target, replacement);
      }
      adjustment.outcome = {
        kind: "confirmed",
        message: decision.message,
        ...(resultingPlanVersionId && { resultingPlanVersionId }),
      };
      record(anchor, adjustment, root);
      ports.redo(anchor.taskId, adjustment.scope.affectedStepIds);
      return true;
    },
  };
}
