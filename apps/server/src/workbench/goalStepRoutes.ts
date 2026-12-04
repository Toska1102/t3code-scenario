import {
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
  TaskDetailHistoryCursor,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { failEnvironmentScopeRequired } from "../auth/http.ts";
import * as auth from "./auth.ts";
import * as GoalStepDetails from "./GoalStepDetails.ts";
import { GoalError } from "@t3tools/workbench-core/goal-persistence";

const invalid = () =>
  new GoalError({
    status: 400,
    code: "invalid_request",
    message: "Invalid step history cursor. Thread targets are resolved by the server only.",
  });
const decodeCursor = Schema.decodeUnknownEffect(TaskDetailHistoryCursor);
const read = Effect.fnUntraced(
  function* (kind: "messages" | "activity") {
    const scopes = yield* auth.WorkbenchAdminScopes;
    if (!scopes.includes(AuthOrchestrationReadScope))
      return yield* failEnvironmentScopeRequired(AuthOrchestrationReadScope);
    const request = yield* HttpServerRequest.HttpServerRequest;
    const query = new URL(request.url, "http://localhost").searchParams;
    const allowed =
      kind === "messages"
        ? ["stepIndex", "afterPosition", "binding", "expectedAttempt", "historicalAttempt", "round"]
        : ["expectedAttempt", "historicalAttempt", "round"];
    if ([...query.keys()].some((key) => !allowed.includes(key) || query.getAll(key).length !== 1))
      return yield* invalid();
    const integer = (key: string) =>
      /^-?\d+$/.test(query.get(key) ?? "") ? Number(query.get(key)) : Number.NaN;
    const expectedAttempt = query.has("expectedAttempt") ? integer("expectedAttempt") : undefined;
    if (
      expectedAttempt !== undefined &&
      (!Number.isSafeInteger(expectedAttempt) || expectedAttempt < 1)
    )
      return yield* invalid();
    const historicalAttempt = query.has("historicalAttempt")
      ? integer("historicalAttempt")
      : undefined;
    if (
      historicalAttempt !== undefined &&
      (!Number.isSafeInteger(historicalAttempt) || historicalAttempt < 1)
    )
      return yield* invalid();
    // A round-addressed read names the archived attempt directly; otherwise the attempt
    // must be an earlier one on the live step.
    const roundId = query.get("round");
    if (roundId !== null && (roundId.trim() === "" || historicalAttempt === undefined))
      return yield* invalid();
    if (
      roundId === null &&
      historicalAttempt !== undefined &&
      (expectedAttempt === undefined || historicalAttempt >= expectedAttempt)
    )
      return yield* invalid();
    const round = roundId === null ? undefined : { roundId, attempt: historicalAttempt! };
    const hasCursor = ["stepIndex", "afterPosition", "binding"].some((key) => query.has(key));
    const cursor = !hasCursor
      ? undefined
      : yield* decodeCursor({
          stepIndex: integer("stepIndex"),
          afterPosition: integer("afterPosition"),
          binding: query.get("binding"),
        }).pipe(Effect.mapError(invalid));
    const { projectId, taskId, stepId } = yield* HttpRouter.params;
    const service = yield* GoalStepDetails.GoalStepDetails;
    const result = yield* kind === "messages"
      ? service.history(
          projectId!,
          taskId!,
          stepId!,
          cursor,
          expectedAttempt,
          historicalAttempt,
          scopes.includes(AuthFilesystemReadScope),
          round,
        )
      : service.activity(projectId!, taskId!, stepId!, expectedAttempt, historicalAttempt, round);
    return HttpServerResponse.jsonUnsafe(result, { headers: { "cache-control": "no-store" } });
  },
  Effect.catchTags({
    GoalError: (error) =>
      Effect.succeed(
        HttpServerResponse.jsonUnsafe(
          { error: { code: error.code, message: error.message } },
          { status: error.status, headers: { "cache-control": "no-store" } },
        ),
      ),
  }),
);

export const layer = Layer.unwrap(
  Effect.map(GoalStepDetails.GoalStepDetails, (service) =>
    HttpRouter.addAll(
      (["messages", "activity"] as const).map((kind) =>
        HttpRouter.route(
          "GET",
          `/api/workbench/projects/:projectId/goals/:taskId/steps/:stepId/${kind}`,
          read(kind).pipe(Effect.provideService(GoalStepDetails.GoalStepDetails, service)),
        ),
      ),
    ).pipe(Layer.provide(auth.layerAuthenticatedAdmin)),
  ),
);
