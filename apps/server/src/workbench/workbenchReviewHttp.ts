import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  type EnvironmentInternalError,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerRespondable from "effect/http/HttpServerRespondable";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import type { WorkbenchReviewService } from "../../../../packages/workbench-core/src/tasks/workbenchReviewService.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import {
  failEnvironmentAuthInvalid,
  failEnvironmentInternal,
  failEnvironmentScopeRequired,
} from "../auth/http.ts";
import * as ServerHttp from "../http.ts";
import { createWorkbenchReviewApp, type WorkbenchReviewAppResponse } from "./workbenchReviewApp.ts";
import { isSqliteBusy } from "./workbenchSqlite.ts";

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
    authenticatedUserId: yield* auth.workbenchReviewerId(session),
    canOperate: session.scopes.includes(AuthOrchestrationOperateScope),
  };
});

const respond = Effect.fn("WorkbenchReviewHttp.respond")(
  (action: () => WorkbenchReviewAppResponse<unknown>) =>
    Effect.try({
      try: action,
      catch: (cause) => ({ _tag: "ReviewOperationFailed" as const, cause }),
    }).pipe(
      Effect.retry({
        while: (error) => isSqliteBusy(error.cause),
        schedule: Schedule.spaced("25 millis"),
        times: 200,
      }),
      Effect.map((response) =>
        HttpServerResponse.jsonUnsafe(response.body, {
          status: response.status,
          headers: { "cache-control": "no-store" },
        }),
      ),
      Effect.catch((error) => failEnvironmentInternal("internal_error", error.cause)),
    ),
);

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

export function createWorkbenchReviewHttpLayer(deps: {
  service: WorkbenchReviewService;
  onDecision?: Effect.Effect<void>;
  canResumeTask?: (taskId: string) => Effect.Effect<boolean>;
}) {
  const app = createWorkbenchReviewApp(deps);
  const canResumeTask = deps.canResumeTask ?? (() => Effect.succeed(true));
  return HttpRouter.addAll(
    [
      HttpRouter.route(
        "GET",
        "/reviews",
        withAdmin((actor) => respond(() => app.handleQueue(actor))),
      ),
      HttpRouter.route(
        "GET",
        "/tasks/:taskId/review",
        withAdmin(({ authenticatedUserId, canOperate }) =>
          Effect.gen(function* () {
            const { taskId } = yield* HttpRouter.params;
            const canDecide = canOperate && (yield* canResumeTask(taskId!));
            return yield* respond(() =>
              app.handleTaskSnapshot({
                authenticatedUserId,
                taskId: taskId!,
                canOperate: canDecide,
              }),
            );
          }),
        ),
      ),
      HttpRouter.route(
        "POST",
        "/reviews/decide",
        withAdmin(({ authenticatedUserId }) =>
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
                  const taskId =
                    typeof body === "object" && body !== null && "taskId" in body
                      ? body.taskId
                      : undefined;
                  const permitted =
                    typeof taskId === "string" ? canResumeTask(taskId) : Effect.succeed(true);
                  return permitted.pipe(
                    Effect.flatMap((resumable) =>
                      respond(() => app.handleDecide({ authenticatedUserId, body, resumable })),
                    ),
                    Effect.tap((response) =>
                      response.status === 200 ? (deps.onDecision ?? Effect.void) : Effect.void,
                    ),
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
