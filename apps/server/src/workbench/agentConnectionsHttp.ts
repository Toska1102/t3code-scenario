import {
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
  HttpServerRespondable,
} from "effect/http";
import {
  AuthOrchestrationOperateScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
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
  const requiredScope =
    request.method === "GET" ? AuthOrchestrationOperateScope : AuthSettingsWriteScope;
  if (!session.scopes.includes(requiredScope)) {
    return yield* failEnvironmentScopeRequired(requiredScope);
  }
  if (request.method !== "GET" && !session.scopes.includes(AuthProvidersManageScope)) {
    return yield* failEnvironmentScopeRequired(AuthProvidersManageScope);
  }
});

class AgentConnectionRequestError extends Schema.TaggedError<AgentConnectionRequestError>()(
  "AgentConnectionRequestError",
  { cause: Schema.Defect() },
) {
  override get message() {
    return "Provider connection request failed.";
  }
}

const dispatchAgentConnectionRoute = (routes: WorkbenchRoute[]) => {
  const handler = Effect.fn("AgentConnections.dispatchRoute")(function* () {
    yield* authenticateRawRoute();
    const request = yield* HttpServerRequest.HttpServerRequest;
    let body: unknown;
    if (request.method !== "GET") {
      body = yield* request.json.pipe(Effect.orElseSucceed(() => undefined));
    }
    const url = requestUrl(request);
    const response = yield* Effect.tryPromise({
      try: () =>
        handleAgentConnectionRequest(routes, {
          method: request.method,
          path: url._tag === "Some" ? stripApiPrefix(url.value.pathname) : "/",
          body,
        }),
      catch: (cause) => new AgentConnectionRequestError({ cause }),
    }).pipe(Effect.catch(() => failEnvironmentInternal("internal_error")));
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

export const layerAgentConnectionRoutes = (routes: WorkbenchRoute[]) => {
  const layers = AGENT_ROUTE_PATHS.map(([method, path]) =>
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
  );
  return Layer.mergeAll(layers[0]!, ...layers.slice(1));
};
