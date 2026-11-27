import {
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
  HttpServerRespondable,
} from "effect/http";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import {
  failEnvironmentAuthInvalid,
  failEnvironmentInternal,
  failEnvironmentScopeRequired,
} from "../auth/http.ts";
import { requestUrl } from "../requestUrl.ts";
import {
  handleAgentConnectionRequest,
  type WorkbenchRoute,
} from "../../../../packages/workbench-adapters/src/http/agents/AgentConnectionRoutes.ts";

/**
 * Server mount for the framework-neutral Agent connection routes; ticket 01
 * owns the final registration in `layerMakeRoutes`. Responses are the core's
 * redacted snapshots, so no secret value ever reaches the wire.
 */

const authenticateRawRoute = Effect.fn("AgentConnections.authenticateRawRoute")(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
  const session = yield* serverAuth.authenticateHttpRequest(request).pipe(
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
  if (!session.scopes.includes(AuthOrchestrationOperateScope)) {
    return yield* failEnvironmentScopeRequired(AuthOrchestrationOperateScope);
  }
});

const dispatchAgentConnectionRoute = (routes: ReadonlyArray<WorkbenchRoute>) => {
  const handler = Effect.fn("AgentConnections.dispatchRoute")(function* () {
    yield* authenticateRawRoute();
    const request = yield* HttpServerRequest.HttpServerRequest;
    let body: unknown;
    if (request.method !== "GET") {
      body = yield* request.json.pipe(Effect.orElseSucceed(() => undefined));
    }
    const url = requestUrl(request);
    const response = yield* Effect.promise(() =>
      handleAgentConnectionRequest(routes, {
        method: request.method,
        path: url._tag === "Some" ? stripApiPrefix(url.value.pathname) : "/",
        body,
      }),
    );
    return HttpServerResponse.jsonUnsafe(response.body, { status: response.status });
  });
  return handler();
};

const stripApiPrefix = (pathname: string) =>
  pathname.startsWith("/api/") ? pathname.slice(4) : pathname;

const AGENT_ROUTE_PATHS = [
  ["GET", "/api/workbench/agents"],
  ["PATCH", "/api/workbench/agents/:instanceId"],
  ["POST", "/api/workbench/agents/:instanceId/default"],
  ["POST", "/api/workbench/agents/:instanceId/enabled"],
  ["POST", "/api/workbench/agents/:instanceId/check"],
  ["POST", "/api/workbench/agents/:instanceId/models"],
  ["PATCH", "/api/workbench/agents/:instanceId/models/:modelId"],
] as const;

/** One layer per registered path, merged the same way `layerMakeRoutes` composes raw routes. */
export const layerAgentConnectionRoutes = (
  routes: ReadonlyArray<WorkbenchRoute>,
): Layer.Layer<HttpRouter.HttpRouter> =>
  Layer.mergeAll(
    ...AGENT_ROUTE_PATHS.map(([method, path]) =>
      HttpRouter.add(
        method,
        path,
        dispatchAgentConnectionRoute(routes).pipe(
          Effect.catchTags({
            EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
            EnvironmentInternalError: HttpServerRespondable.toResponse,
            EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
          }),
          Effect.withTracerEnabled(false),
        ),
      ),
    ),
  );
