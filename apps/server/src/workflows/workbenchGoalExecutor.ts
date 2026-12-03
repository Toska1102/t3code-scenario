import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  GOAL_EXECUTOR_NAME,
  GOAL_EXECUTOR_VERSION,
  WorkbenchGoalRunPayload,
} from "@t3tools/contracts";
import { GoalExecutionOutcome, type GoalExecution } from "../workbench/WorkbenchGoalExecution.ts";
import * as Workflows from "./Workflows.ts";
import { step, stop, workflow, type InRun } from "./workflow.ts";
import { ask } from "./workflowAgent.ts";

const decodePayload = Schema.decodeUnknownEffect(WorkbenchGoalRunPayload);
export const makeWorkbenchGoalExecutor = (execution: GoalExecution["Service"]) =>
  workflow(
    GOAL_EXECUTOR_NAME,
    {
      version: GOAL_EXECUTOR_VERSION,
      payload: WorkbenchGoalRunPayload,
      returns: Schema.Void,
      onEnd: (payload, end) =>
        end.outcome === "cancelled"
          ? execution.cancel(payload.taskId, payload.key, end.id)
          : Effect.void,
    },
    (payload, run) =>
      Effect.gen(function* () {
        const context = yield* Effect.context<InRun>();
        for (let cycle = 0; ; cycle++) {
          const outcome = yield* step(
            `advance/${cycle}`,
            { returns: GoalExecutionOutcome, retry: { times: 0 } },
            execution
              .authorize(payload, run.id)
              .pipe(
                Effect.andThen(execution.advance(payload, cycle)),
                Effect.provideContext(context),
              ),
          );
          if (outcome.status === "completed" || outcome.status === "cancelled") return;
          if (outcome.status === "failed") return yield* stop(outcome.message);
          yield* ask(`goal-control/${cycle}`, {
            title: outcome.message,
            choices: ["continue"],
            data: {
              taskId: payload.taskId,
              messages: outcome.messages,
              reviewVersion: outcome.reviewVersion,
            },
          });
        }
      }),
  );

export const guardGoalStarts = (
  service: Workflows.Workflows["Service"],
  execution: GoalExecution["Service"],
) =>
  Workflows.Workflows.of({
    ...service,
    start: Effect.fn("workbenchGoalExecutor.start")(function* (name, input, options) {
      if (name === GOAL_EXECUTOR_NAME) {
        const refused = () =>
          new Workflows.WorkflowInputError({
            problem: "Root goals require a registered intent and an exact executor version.",
          });
        if (options.version !== GOAL_EXECUTOR_VERSION || options.parent !== undefined)
          return yield* refused();
        const payload = yield* decodePayload(input).pipe(Effect.mapError(refused));
        if (payload.key !== options.idempotencyKey) return yield* refused();
        yield* execution.authorize(payload).pipe(Effect.mapError(refused));
      }
      return yield* service.start(name, input, options);
    }),
  });
