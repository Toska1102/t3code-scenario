import { WorkbenchActor } from "@t3tools/workbench-adapters";
import { AuthSettingsWriteScope, type AuthEnvironmentScope } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerRespondable from "effect/http/HttpServerRespondable";
import * as HttpRouter from "effect/http/HttpRouter";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import {
  failEnvironmentAuthInvalid,
  failEnvironmentInternal,
  failEnvironmentScopeRequired,
} from "../auth/http.ts";

export class WorkbenchAdminScopes extends Context.Service<
  WorkbenchAdminScopes,
  readonly AuthEnvironmentScope[]
>()("t3/workbench/auth/WorkbenchAdminScopes") {}

const authenticateAdmin = Effect.gen(function* () {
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
  if (!session.scopes.includes(AuthSettingsWriteScope)) {
    return yield* failEnvironmentScopeRequired(AuthSettingsWriteScope);
  }
  return {
    actor: WorkbenchActor.WorkbenchActor.of({ subject: session.subject }),
    scopes: session.scopes,
  };
});

/**
 * Every workbench route runs as the signed-in session that T3 already
 * authenticated. One scope gates the whole workbench: anyone who may change
 * this environment's settings is a workbench admin, and there is no lesser role.
 */
export const layerAuthenticatedAdmin = Layer.unwrap(
  Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    return HttpRouter.middleware<{
      provides: WorkbenchActor.WorkbenchActor | WorkbenchAdminScopes;
    }>()((httpEffect) =>
      authenticateAdmin.pipe(
        Effect.provideService(EnvironmentAuth.EnvironmentAuth, auth),
        Effect.flatMap(({ actor, scopes }) =>
          httpEffect.pipe(
            Effect.provideService(WorkbenchActor.WorkbenchActor, actor),
            Effect.provideService(WorkbenchAdminScopes, scopes),
          ),
        ),
        Effect.catchTags({
          EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
          EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
          EnvironmentInternalError: HttpServerRespondable.toResponse,
        }),
      ),
    ).layer;
  }),
);
