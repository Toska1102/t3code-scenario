import { WorkbenchProjectActivity } from "@t3tools/workbench-contracts";
import { Projects } from "@t3tools/workbench-core";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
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

export const routes = [HttpRouter.route("GET", "/projects/:id/activity", load)];
