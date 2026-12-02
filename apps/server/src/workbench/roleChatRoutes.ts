import { SubmitWorkbenchRoleChat } from "@t3tools/contracts";
import { WorkbenchActor } from "@t3tools/workbench-adapters";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import type { ProjectRoleChatError } from "../../../../packages/workbench-core/src/projects/application/ProjectRoleChat.ts";
import { layerAuthenticatedExecutionAdmin, layerAuthenticatedTaskReader } from "./auth.ts";
import { WorkbenchRoleChat } from "./WorkbenchRoleChat.ts";
import { decodeWorkbenchBody } from "./workbenchRequest.ts";

const json = (body: unknown, status = 200) =>
  HttpServerResponse.jsonUnsafe(body, { status, headers: { "cache-control": "no-store" } });
const statusByCode = {
  not_found: 404,
  not_executable: 422,
  request_conflict: 409,
  organization_changed: 409,
  answer_failed: 422,
  storage_failed: 500,
} satisfies Record<ProjectRoleChatError["code"], number>;
const respond = ({ code, message }: ProjectRoleChatError) =>
  Effect.succeed(json({ error: { code, message } }, statusByCode[code]));

const roles = Effect.gen(function* () {
  const { projectId } = yield* HttpRouter.params;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const kind = new URL(request.url, "http://localhost").searchParams.get("kind");
  return json(
    yield* (yield* WorkbenchRoleChat).roles(
      projectId!,
      kind === "feedback" ? "feedback" : "question",
    ),
  );
}).pipe(Effect.catchTags({ ProjectRoleChatError: respond }));

const submit = Effect.gen(function* () {
  const { projectId } = yield* HttpRouter.params;
  const { subject } = yield* WorkbenchActor.WorkbenchActor;
  const input = yield* Effect.result(decodeWorkbenchBody(SubmitWorkbenchRoleChat));
  if (input._tag === "Failure")
    return json(
      { error: { code: "invalid_request", message: "Invalid project chat message." } },
      400,
    );
  return json(yield* (yield* WorkbenchRoleChat).submit(projectId!, subject, input.success), 202);
}).pipe(Effect.catchTags({ ProjectRoleChatError: respond }));

const path = "/api/workbench/projects/:projectId/chat";
export const layer = Layer.unwrap(
  Effect.map(WorkbenchRoleChat, (chat) =>
    Layer.mergeAll(
      HttpRouter.addAll([HttpRouter.route("GET", `${path}/roles`, roles)]).pipe(
        Layer.provide(layerAuthenticatedTaskReader),
      ),
      HttpRouter.addAll([HttpRouter.route("POST", path, submit)]).pipe(
        Layer.provide(layerAuthenticatedExecutionAdmin),
      ),
    ).pipe(HttpRouter.provideRequest(Layer.succeed(WorkbenchRoleChat, chat))),
  ),
);
