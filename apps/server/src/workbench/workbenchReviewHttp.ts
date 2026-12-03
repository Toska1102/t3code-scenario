import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  WorkbenchTaskReviewSnapshot,
  type EnvironmentInternalError,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerRespondable from "effect/http/HttpServerRespondable";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import {
  failEnvironmentAuthInvalid,
  failEnvironmentInternal,
  failEnvironmentScopeRequired,
} from "../auth/http.ts";
import * as ServerHttp from "../http.ts";
import type {
  DecideReviewInput,
  WorkbenchReviewErrorCode,
} from "../../../../packages/workbench-core/src/tasks/workbenchReviewService.ts";
import type { makeReviewOperations } from "./WorkbenchRuntimeReviews.ts";

type ReviewOperations = ReturnType<typeof makeReviewOperations>;

const authenticateAdmin = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const session = yield* auth.authenticateHttpRequest(request).pipe(
    Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, (error) =>
      failEnvironmentAuthInvalid(
        EnvironmentAuth.serverAuthCredentialReason(error),
        EnvironmentAuth.serverAuthDpopFailureReason(error),
      ),
    ),
    Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
      failEnvironmentInternal("internal_error", error),
    ),
  );
  if (!session.scopes.includes(AuthSettingsWriteScope))
    return yield* failEnvironmentScopeRequired(AuthSettingsWriteScope);
  if (request.method === "GET" && !session.scopes.includes(AuthOrchestrationReadScope))
    return yield* failEnvironmentScopeRequired(AuthOrchestrationReadScope);
  if (request.method === "POST" && !session.scopes.includes(AuthOrchestrationOperateScope))
    return yield* failEnvironmentScopeRequired(AuthOrchestrationOperateScope);
  return {
    actorId: yield* auth.workbenchReviewerId(session),
    canOperate: session.scopes.includes(AuthOrchestrationOperateScope),
  };
});

const ERROR_STATUS: Record<WorkbenchReviewErrorCode, 403 | 404 | 409 | 422> = {
  wrong_reviewer: 403,
  unknown_task: 404,
  unknown_step: 404,
  review_not_open: 409,
  review_read_only: 409,
  review_paused: 409,
  idempotency_conflict: 409,
  invalid_step_completion: 409,
  blank_reason: 422,
  invalid_return_target: 422,
};

const json = (body: unknown, status = 200) =>
  HttpServerResponse.jsonUnsafe(body, { status, headers: { "cache-control": "no-store" } });

const snapshotJson = HttpServerResponse.schemaJson(WorkbenchTaskReviewSnapshot);

const respond = <A>(
  action: Effect.Effect<A, Effect.Error<ReturnType<ReviewOperations["decideReview"]>>>,
  onSuccess: (
    body: A,
  ) => Effect.Effect<HttpServerResponse.HttpServerResponse, EnvironmentInternalError> = (body) =>
    Effect.succeed(json(body)),
) =>
  action.pipe(
    Effect.matchEffect({
      onSuccess,
      onFailure: (error) =>
        "code" in error
          ? Effect.succeed(
              json(
                { error: { code: error.code, message: error.message } },
                ERROR_STATUS[error.code],
              ),
            )
          : failEnvironmentInternal("internal_error", error.cause),
    }),
  );

function decodeDecision(body: unknown): DecideReviewInput | undefined {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return;
  const { taskId, stepId, attempt, decision, reason, returnToStepId, requestId } = body as Record<
    string,
    unknown
  >;
  if (
    typeof taskId !== "string" ||
    !taskId ||
    typeof stepId !== "string" ||
    !stepId ||
    typeof attempt !== "number" ||
    !Number.isSafeInteger(attempt) ||
    attempt < 1 ||
    (decision !== "approve" && decision !== "return") ||
    (requestId !== undefined && (typeof requestId !== "string" || !requestId.trim()))
  )
    return;
  return {
    taskId,
    stepId,
    attempt,
    decision,
    ...(typeof reason === "string" ? { reason } : {}),
    ...(typeof returnToStepId === "string" ? { returnToStepId } : {}),
    ...(requestId === undefined ? {} : { requestId }),
  };
}

const withAdmin = <Requirements>(
  handle: (
    actor: Effect.Success<typeof authenticateAdmin>,
  ) => Effect.Effect<HttpServerResponse.HttpServerResponse, EnvironmentInternalError, Requirements>,
) =>
  authenticateAdmin.pipe(
    Effect.flatMap(handle),
    Effect.catchTags({
      EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
      EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
      EnvironmentInternalError: HttpServerRespondable.toResponse,
    }),
  );

export function createWorkbenchReviewHttpLayer(reviews: ReviewOperations) {
  return HttpRouter.addAll(
    [
      HttpRouter.route(
        "GET",
        "/reviews",
        withAdmin(({ actorId }) =>
          respond(reviews.listOpenReviews(actorId).pipe(Effect.map((reviews) => ({ reviews })))),
        ),
      ),
      HttpRouter.route(
        "GET",
        "/tasks/:taskId/review",
        withAdmin(({ actorId, canOperate }) =>
          Effect.gen(function* () {
            const { taskId } = yield* HttpRouter.params;
            return yield* respond(reviews.getTaskSnapshot(taskId!, actorId, canOperate), (body) =>
              snapshotJson(body, { headers: { "cache-control": "no-store" } }).pipe(
                Effect.catch((error) => failEnvironmentInternal("internal_error", error)),
              ),
            );
          }),
        ),
      ),
      HttpRouter.route(
        "POST",
        "/reviews/decide",
        withAdmin(({ actorId }) =>
          Effect.gen(function* () {
            const request = yield* HttpServerRequest.HttpServerRequest;
            return yield* request.json.pipe(
              Effect.matchEffect({
                onFailure: () =>
                  Effect.succeed(
                    HttpServerResponse.jsonUnsafe(
                      {
                        error: {
                          code: "invalid_request",
                          message: "Expected a JSON review decision",
                        },
                      },
                      { status: 400 },
                    ),
                  ),
                onSuccess: (body) => {
                  const input = decodeDecision(body);
                  if (!input) {
                    return Effect.succeed(
                      json(
                        {
                          error: {
                            code: "invalid_request",
                            message: "taskId, stepId, attempt and decision are required",
                          },
                        },
                        400,
                      ),
                    );
                  }
                  return respond(
                    reviews
                      .decideReview(input, { actorId })
                      .pipe(Effect.map((review) => ({ review }))),
                  );
                },
              }),
            );
          }),
        ),
      ),
    ],
    { prefix: "/api/workbench" },
  ).pipe(Layer.provide(ServerHttp.layerApiBodyLimit));
}
