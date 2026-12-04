import { WorkbenchActor } from "@t3tools/workbench-adapters";
import {
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationReadScope,
  SendWorkbenchGoalMessage,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as ServerHttp from "../http.ts";
import * as auth from "./auth.ts";
import { ManualRootConversation } from "./ManualRootConversation.ts";
import { GoalError } from "@t3tools/workbench-core/goal-persistence";

const path = "/api/workbench/projects/:projectId/tasks/:taskId/root-conversation";
const json = (value: unknown, status = 200) =>
  HttpServerResponse.jsonUnsafe(value, { status, headers: { "cache-control": "no-store" } });
const invalid = () =>
  new GoalError({ status: 400, code: "invalid_request", message: "请求不接受岗位或线程标识。" });
const decode = Schema.decodeUnknownEffect(SendWorkbenchGoalMessage, { onExcessProperty: "error" });
const decodeRetry = Schema.decodeUnknownEffect(Schema.Record(Schema.String, Schema.Never));
const requestScope = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (new URL(request.url, "http://localhost").search) return yield* invalid();
  const { projectId, taskId } = yield* HttpRouter.params;
  return { request, projectId: projectId!, taskId: taskId! };
});
const read = Effect.gen(function* () {
  const { projectId, taskId } = yield* requestScope;
  return json(yield* (yield* ManualRootConversation).read(projectId, taskId));
});
const write = Effect.fn("ManualRootRoutes.write")(function* (retry: boolean) {
  const { request, projectId, taskId } = yield* requestScope;
  const { subject } = yield* WorkbenchActor.WorkbenchActor;
  const scopes = yield* auth.WorkbenchAdminScopes;
  const allowMaterials = [
    AuthFilesystemReadScope,
    AuthFilesystemWriteScope,
    AuthOrchestrationReadScope,
  ].every((scope) => scopes.includes(scope));
  const service = yield* ManualRootConversation;
  if (retry) {
    yield* request.json.pipe(Effect.flatMap(decodeRetry), Effect.mapError(invalid));
    yield* service.retry(projectId, taskId, subject, allowMaterials);
  } else {
    const input = yield* request.json.pipe(Effect.flatMap(decode), Effect.mapError(invalid));
    yield* service.send(projectId, taskId, subject, input, allowMaterials);
  }
  return json({ taskId }, 202);
});
const respond = <R>(effect: Effect.Effect<HttpServerResponse.HttpServerResponse, GoalError, R>) =>
  effect.pipe(
    Effect.catch((error) =>
      Effect.succeed(json({ error: { code: error.code, message: error.message } }, error.status)),
    ),
  );

export const layer = Layer.unwrap(
  Effect.map(ManualRootConversation, (service) =>
    Layer.mergeAll(
      HttpRouter.add(
        "GET",
        path,
        respond(read.pipe(Effect.provideService(ManualRootConversation, service))),
      ).pipe(Layer.provide(auth.layerAuthenticatedTaskReader)),
      HttpRouter.addAll([
        HttpRouter.route(
          "POST",
          `${path}/messages`,
          respond(write(false).pipe(Effect.provideService(ManualRootConversation, service))),
        ),
        HttpRouter.route(
          "POST",
          `${path}/retry`,
          respond(write(true).pipe(Effect.provideService(ManualRootConversation, service))),
        ),
      ]).pipe(Layer.provide(auth.layerAuthenticatedExecutionAdmin)),
    ).pipe(Layer.provide(ServerHttp.layerApiBodyLimit)),
  ),
);
