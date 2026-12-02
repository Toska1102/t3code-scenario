import type { ProjectChatCursor } from "../../../workbench-core/src/projects/application/ProjectChat.ts";
import { WorkbenchProjectChat } from "../../../contracts/src/workbenchProjectChat.ts";
import { WorkbenchProjectActivity } from "@t3tools/workbench-contracts";
import { Projects } from "@t3tools/workbench-core";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import { WorkbenchActor } from "./WorkbenchActor.ts";
import { failure, internal, json } from "./respond.ts";

const load = Effect.gen(function* () {
  const { id } = yield* HttpRouter.params;
  if (!id) return failure(400, { code: "invalid_request", message: "Project ID is required." });
  const { subject, reviewerId, localReviewerId } = yield* WorkbenchActor;
  const projects = yield* Projects.Projects;
  return json(
    WorkbenchProjectActivity.ProjectActivity,
    yield* projects.loadActivity(id, reviewerId ?? subject, localReviewerId),
  );
}).pipe(
  Effect.catchTags({
    ProjectNotFoundError: (error) =>
      Effect.succeed(failure(404, { code: "not_found", id: error.id, message: error.message })),
    ProjectRepositoryError: internal,
    ProjectActivityRepositoryError: internal,
  }),
);

const chat = Effect.gen(function* () {
  const { id } = yield* HttpRouter.params;
  const { url } = yield* HttpServerRequest.HttpServerRequest;
  const params = new URL(url, "http://localhost").searchParams;
  const before = params.get("before");
  const after = params.get("after");
  const position = Number(before ?? after);
  if ((before !== null && after !== null) || !Number.isSafeInteger(position) || position < 0)
    return failure(400, { code: "invalid_request", message: "Invalid project chat cursor." });
  const cursor: ProjectChatCursor =
    before !== null ? { before: position } : after !== null ? { after: position } : undefined;
  const projects = yield* Projects.Projects;
  return json(WorkbenchProjectChat, yield* projects.loadChat(id!, cursor));
}).pipe(
  Effect.catchTags({
    ProjectNotFoundError: (error) =>
      Effect.succeed(failure(404, { code: "not_found", id: error.id, message: error.message })),
    ProjectRepositoryError: internal,
    ProjectActivityRepositoryError: internal,
  }),
);

export const routes = [
  HttpRouter.route("GET", "/projects/:id/activity", load),
  HttpRouter.route("GET", "/projects/:id/chat", chat),
];
