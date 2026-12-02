import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  adjustmentConversation,
  answersAdjustmentQuestion,
  currentAdjustmentStep,
  decideGoalAdjustment,
  dispatchedAdjustmentSteps,
  failedGoalAdjustment,
  goalAdjustmentScope,
  type GoalAdjustment,
  type GoalAdjustmentDecision,
  type GoalAdjustmentRequest,
} from "../domain/GoalAdjustment.ts";
import type { WorkbenchTaskReviewState } from "../workbenchReview.ts";

type GoalAnchor = { readonly projectId: string; readonly taskId: string };
type AdjustmentGoal = GoalAnchor & {
  readonly actor: string;
  readonly planSaved: boolean;
  readonly execution?: { readonly workflowVersionId?: string | undefined } | undefined;
  readonly steps: readonly {
    readonly id: string;
    readonly nodeId: string;
    readonly attempt: number;
    readonly status: string;
    input: string;
    expectedOutput: string;
  }[];
  readonly messages: {
    readonly requestId: string;
    readonly text: string;
    readonly actorId?: string;
    readonly allowMaterials?: boolean;
    readonly adjustment?: GoalAdjustment;
    handled: boolean;
  }[];
  runIntents?: Record<string, GoalAnchor & { readonly key: string; readonly ownerId: string }>;
  adjustmentRunKey?: string;
  result: unknown;
  pendingResult?: unknown;
  retryDelivery?: boolean;
  status: string;
};

export class GoalAdjustmentRejection extends Schema.TaggedError<GoalAdjustmentRejection>()(
  "GoalAdjustmentRejection",
  {
    code: Schema.Literals(["idempotency_conflict", "adjustment_conflict", "not_executable"]),
    message: Schema.String,
  },
) {}

const staleAdjustment =
  "The target attempt or plan changed. Select the current step and submit again.";

export function createGoalAdjustments<
  State extends AdjustmentGoal,
  E extends { readonly message: string },
>(ports: {
  mutate: (taskId: string, action: (state: State) => void) => Effect.Effect<State, E>;
  requireOpen: (state: State) => void;
  authorizeMaterials: (state: State, actor: string, allowMaterials: boolean) => void;
  followupKey: (taskId: string, requestId: string) => string;
  sameRequest: (left: GoalAdjustmentRequest, right: GoalAdjustmentRequest) => boolean;
  readReview: (taskId: string) => WorkbenchTaskReviewState | undefined;
  recordAdjustment: (
    anchor: GoalAnchor,
    snapshot: {
      readonly kind: "request" | NonNullable<GoalAdjustment["outcome"]>["kind"];
      readonly text: string;
      readonly step: { readonly id: string; readonly attempt: number };
      readonly scope: GoalAdjustment["scope"] & { readonly resultingPlanVersionId?: string };
    },
    actor: { readonly id: string; readonly name?: string },
  ) => void;
  redo: (taskId: string, affectedStepIds: readonly string[]) => void;
}) {
  function record(
    anchor: GoalAnchor,
    { request, scope, outcome }: GoalAdjustment,
    actor: { id: string; name?: string },
  ) {
    ports.recordAdjustment(
      anchor,
      {
        kind: outcome?.kind ?? "request",
        text: outcome?.message ?? request.text,
        step: { id: request.stepId, attempt: request.attempt },
        scope: {
          ...scope,
          ...(outcome?.resultingPlanVersionId && {
            resultingPlanVersionId: outcome.resultingPlanVersionId,
          }),
        },
      },
      actor,
    );
  }

  function fail(anchor: GoalAnchor, adjustment: GoalAdjustment, message: string) {
    adjustment.outcome = failedGoalAdjustment(message);
    record(anchor, adjustment, { id: "workbench" });
  }

  return {
    fail,
    submit(taskId: string, actor: string, input: GoalAdjustmentRequest, allowMaterials: boolean) {
      return ports.mutate(taskId, (state) => {
        const existing = state.messages.find((item) => item.requestId === input.requestId);
        if (existing) {
          if (
            !existing.adjustment ||
            existing.actorId !== actor ||
            !ports.sameRequest(existing.adjustment.request, input)
          )
            throw new GoalAdjustmentRejection({
              code: "idempotency_conflict",
              message: "This requestId already belongs to a different message.",
            });
          return;
        }
        ports.requireOpen(state);
        ports.authorizeMaterials(state, actor, allowMaterials);
        const latest = state.messages.findLast((item) => item.adjustment)?.adjustment;
        const reviewed = ports.readReview(taskId);
        const answersQuestion = answersAdjustmentQuestion(input, latest);
        if (
          latest &&
          (!latest.outcome ||
            (latest.outcome.kind === "clarification" &&
              currentAdjustmentStep(latest.request, state, reviewed) &&
              !answersQuestion))
        )
          throw new GoalAdjustmentRejection({
            code: "adjustment_conflict",
            message: "A task adjustment is already pending.",
          });
        const target = state.planSaved && currentAdjustmentStep(input, state, reviewed);
        if (!reviewed || !target)
          throw new GoalAdjustmentRejection({
            code: "adjustment_conflict",
            message: staleAdjustment,
          });
        if (input.action === "retry" && target.status !== "failed")
          throw new GoalAdjustmentRejection({
            code: "not_executable",
            message: "Only a failed step can be retried.",
          });
        if (!input.text.trim())
          throw new GoalAdjustmentRejection({
            code: "not_executable",
            message: "Enter the intended adjustment.",
          });
        if (input.clarifies && !answersQuestion)
          throw new GoalAdjustmentRejection({
            code: "adjustment_conflict",
            message: "The clarification no longer matches the pending adjustment.",
          });
        const adjustment = { request: input, scope: goalAdjustmentScope(input, reviewed) };
        state.messages.push({
          requestId: input.requestId,
          text: input.text,
          actorId: actor,
          handled: false,
          allowMaterials,
          adjustment,
        });
        const key = ports.followupKey(taskId, input.requestId);
        (state.runIntents ??= {})[key] = {
          key,
          taskId,
          projectId: state.projectId,
          ownerId: state.actor,
        };
        record(state, adjustment, { id: actor });
      });
    },
    execute: Effect.fn("GoalAdjustments.execute")(function* <F, R>(
      task: State,
      adjustment: GoalAdjustment,
      key: string,
      root: { id: string; name: string },
      confirm: (
        target: State["steps"][number],
        conversation: ReturnType<typeof adjustmentConversation>,
      ) => Effect.Effect<GoalAdjustmentDecision, F, R>,
      pinPlan: (state: State) => string,
    ) {
      const { request } = adjustment;
      const step = task.steps.find((item) => item.id === request.stepId)!;
      const conversation = adjustmentConversation(
        adjustment,
        (id) => task.messages.find((item) => item.requestId === id)?.adjustment,
      );
      const decision: GoalAdjustmentDecision =
        request.action === "retry"
          ? {
              decision: "confirm",
              message: "Retry the failed step with its original requirements.",
            }
          : yield* confirm(step, conversation);
      let confirmed = false;
      const state = yield* ports.mutate(task.taskId, (state) => {
        confirmed = false;
        ports.requireOpen(state);
        const command = state.messages.find((entry) => entry.requestId === request.requestId)!;
        if (command.handled) return;
        command.handled = true;
        const pending = command.adjustment!;
        const reviewed = ports.readReview(task.taskId);
        const target = currentAdjustmentStep(request, state, reviewed);
        if (!target || !reviewed) {
          fail(state, pending, staleAdjustment);
          return;
        }
        const { outcome, replacement } = decideGoalAdjustment(pending, target, decision);
        pending.outcome = outcome;
        if (outcome.kind === "confirmed") {
          if (replacement) {
            Object.assign(target, replacement);
            pending.outcome = { ...outcome, resultingPlanVersionId: pinPlan(state) };
          }
          const rework = dispatchedAdjustmentSteps(
            pending.scope.affectedStepIds,
            state.steps,
            reviewed,
          );
          if (rework.length) ports.redo(task.taskId, rework);
          const attempt = ports.readReview(task.taskId)?.stepRuns[request.stepId]?.attempt;
          if (attempt !== undefined) pending.outcome = { ...pending.outcome, attempt };
        }
        record(
          state,
          pending,
          outcome.kind === "failed" || request.action === "retry" ? { id: "workbench" } : root,
        );
        if (outcome.kind !== "confirmed") return;
        state.adjustmentRunKey = key;
        state.result = null;
        delete state.pendingResult;
        delete state.retryDelivery;
        state.status = "running";
        confirmed = true;
      });
      return { state, confirmed };
    }),
  };
}
