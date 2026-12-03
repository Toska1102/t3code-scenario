import { createWorkbenchReviewService } from "../workbenchReviewService.ts";
import type {
  WorkbenchReviewRecord,
  WorkbenchReviewStep,
  WorkbenchTaskReviewState,
} from "../workbenchReview.ts";
import {
  goalDependenciesCurrent,
  type GoalOutput,
  type GoalReviewGates,
} from "../domain/GoalOutput.ts";
import type { WorkbenchReviewStore } from "./WorkbenchReviewStore.ts";

interface GoalAttempt extends GoalOutput {
  readonly dependsOn: readonly string[];
  attempt: number;
  status: string;
  output?: string | undefined;
  message?: string | undefined;
  clarifications?: readonly unknown[] | undefined;
}

interface GoalAttempts<Step extends GoalAttempt> {
  readonly taskId: string;
  readonly steps: Step[];
  rework?: Record<string, { review: WorkbenchReviewRecord; output?: string }>;
}

export function hasReadyGoalStep(
  steps: readonly GoalAttempt[],
  reviewed: WorkbenchTaskReviewState,
  gates: GoalReviewGates,
  localReviewerId?: string,
): boolean {
  return steps.some((step) => {
    const attempt = reviewed.stepRuns[step.id]?.attempt;
    return (
      attempt !== undefined &&
      (attempt > step.attempt || (attempt === step.attempt && step.status === "pending")) &&
      goalDependenciesCurrent(step.dependsOn, steps, reviewed, gates, localReviewerId)
    );
  });
}

export function createGoalReviews(store: WorkbenchReviewStore, localReviewerId?: string) {
  const reviews = createWorkbenchReviewService({ store });
  return {
    get: reviews.getTask,
    redo: reviews.redo,
    /** Binds the outputs an attempt's dispatched context contained, so rework follows them. */
    recordConsumption(
      taskId: string,
      stepId: string,
      attempt: number,
      consumed: readonly { readonly stepId: string; readonly attempt: number }[],
    ) {
      reviews.recordConsumption({ taskId, stepId, attempt, consumed });
    },
    ensure(taskId: string, steps: readonly WorkbenchReviewStep[]) {
      // The goal executor records each dispatch, so absence there is a real "never ran".
      if (!reviews.getTask(taskId))
        reviews.createTask({ taskId, steps, consumptionRecording: true });
    },
    startRound(taskId: string, steps: readonly WorkbenchReviewStep[]) {
      return reviews.startRound({ taskId, steps, consumptionRecording: true });
    },
    retryFailed(goal: GoalAttempts<GoalAttempt>) {
      const failed = goal.steps.filter((step) => step.status === "failed");
      if (failed.length === 0) return;
      store.mutateTask(goal.taskId, (state) => {
        for (const step of failed) {
          const run = state.stepRuns[step.id];
          if (run?.attempt === step.attempt) {
            run.attempt++;
            run.status = "pending";
            step.attempt = run.attempt;
            step.status = "pending";
            delete step.message;
          }
        }
        return state;
      });
    },
    beginStep<Step extends GoalAttempt>(
      goal: GoalAttempts<Step>,
      stepId: string,
      gates: GoalReviewGates,
    ) {
      const target = goal.steps.find((step) => step.id === stepId);
      const reviewed = reviews.getTask(goal.taskId);
      const attempt = reviewed?.stepRuns[stepId]?.attempt;
      if (
        !target ||
        !reviewed ||
        attempt === undefined ||
        target.attempt > attempt ||
        (target.attempt === attempt &&
          (target.status === "succeeded" ||
            target.status === "waiting_input" ||
            target.status === "failed")) ||
        !goalDependenciesCurrent(target.dependsOn, goal.steps, reviewed, gates, localReviewerId)
      )
        return;
      if (target.attempt < attempt) {
        const returned = reviewed.reviews.findLast(
          (record) =>
            record.status === "returned" &&
            record.returnToStepId === stepId &&
            reviewed.stepRuns[record.stepId]?.attempt === record.attempt + 1,
        );
        if (returned) {
          (goal.rework ??= {})[stepId] = {
            review: returned,
            ...(target.output === undefined ? {} : { output: target.output }),
          };
        } else {
          delete goal.rework?.[stepId];
        }
        delete target.clarifications;
      }
      target.status = "running";
      target.attempt = attempt;
      delete target.message;
      delete target.output;
      return {
        item: target,
        dependencies: target.dependsOn.map((id) => goal.steps.find((step) => step.id === id)!),
        rework: goal.rework?.[stepId],
      };
    },
    settleStep(
      goal: GoalAttempts<GoalAttempt>,
      stepId: string,
      attempt: number,
      outcome: { readonly error: string } | { readonly needsInput: boolean; readonly text: string },
    ) {
      const target = goal.steps.find((step) => step.id === stepId);
      const run = reviews.getTask(goal.taskId)?.stepRuns[stepId];
      if (target?.attempt !== attempt || target.status !== "running" || run?.attempt !== attempt)
        return;
      if ("error" in outcome) {
        target.status = "failed";
        target.message = outcome.error;
      } else if (outcome.needsInput) {
        target.status = "waiting_input";
        target.message = outcome.text;
      } else {
        target.output = outcome.text;
        target.status = "succeeded";
        reviews.completeStep({ taskId: goal.taskId, stepId, attempt });
        delete goal.rework?.[stepId];
      }
    },
  };
}
