import { WorkbenchActor } from "@t3tools/workbench-adapters";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerRespondable from "effect/http/HttpServerRespondable";
import * as HttpRouter from "effect/http/HttpRouter";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as LocalWorkbenchUser from "./LocalWorkbenchUser.ts";
import {
  failEnvironmentAuthInvalid,
  failEnvironmentInternal,
  failEnvironmentScopeRequired,
} from "../auth/http.ts";

export class WorkbenchAdminScopes extends Context.Service<
  WorkbenchAdminScopes,
  readonly AuthEnvironmentScope[]
>()("t3/workbench/auth/WorkbenchAdminScopes") {}

const authenticateAdmin = Effect.fn("WorkbenchAuth.authenticateAdmin")(function* (
  scopes: ReadonlyArray<AuthEnvironmentScope>,
  localReviewerId: string | undefined,
) {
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
  for (const scope of scopes) {
    if (!session.scopes.includes(scope)) return yield* failEnvironmentScopeRequired(scope);
  }
  return {
    actor: WorkbenchActor.WorkbenchActor.of({
      subject: session.subject,
      reviewerId: yield* serverAuth.workbenchReviewerId(session),
      localReviewerId,
    }),
    scopes: session.scopes,
  };
});

const layerAuthenticated = (scopes: ReadonlyArray<AuthEnvironmentScope>) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const localReviewerId = yield* LocalWorkbenchUser.LocalWorkbenchUser;
      return HttpRouter.middleware<{
        provides: WorkbenchActor.WorkbenchActor | WorkbenchAdminScopes;
      }>()((httpEffect) =>
        authenticateAdmin(scopes, localReviewerId).pipe(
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

export const layerAuthenticatedAdmin = layerAuthenticated([AuthSettingsWriteScope]);
export const layerAuthenticatedExecutionAdmin = layerAuthenticated([
  AuthSettingsWriteScope,
  AuthOrchestrationOperateScope,
]);

export const layerAuthenticatedTaskReader = layerAuthenticated([
  AuthSettingsWriteScope,
  AuthOrchestrationReadScope,
]);
