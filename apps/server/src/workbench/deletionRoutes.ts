import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as auth from "./auth.ts";
import * as Deletion from "./WorkbenchDeletion.ts";

const remove = Effect.fn("WorkbenchDeletionHttp.remove")(
  function* (kind: "team" | "project" | "goal" | "manual") {
    const { teamId, projectId, taskId } = yield* HttpRouter.params;
    const service = yield* Deletion.WorkbenchDeletion;
    yield* service.remove(
      kind === "team"
        ? { kind, id: teamId! }
        : kind === "project"
          ? { kind, id: projectId! }
          : { kind, id: taskId!, projectId: projectId! },
    );
    return HttpServerResponse.empty({ status: 204, headers: { "cache-control": "no-store" } });
  },
  Effect.catchTags({
    WorkbenchDeletionError: ({ status, message }) =>
      Effect.succeed(
        HttpServerResponse.jsonUnsafe(
          {
            error: {
              code:
                status === 404 ? "not_found" : status === 409 ? "active_execution" : "unavailable",
              message,
            },
          },
          { status, headers: { "cache-control": "no-store" } },
        ),
      ),
  }),
);

export const layer = Layer.mergeAll(
  HttpRouter.addAll([
    HttpRouter.route("DELETE", "/api/workbench/teams/:teamId", remove("team")),
    HttpRouter.route("DELETE", "/api/workbench/projects/:projectId", remove("project")),
  ]).pipe(Layer.provide(auth.layerAuthenticatedAdmin)),
  HttpRouter.addAll([
    HttpRouter.route("DELETE", "/api/workbench/projects/:projectId/goals/:taskId", remove("goal")),
    HttpRouter.route(
      "DELETE",
      "/api/workbench/projects/:projectId/tasks/:taskId",
      remove("manual"),
    ),
  ]).pipe(Layer.provide(auth.layerAuthenticatedExecutionAdmin)),
).pipe(HttpRouter.provideRequest(Deletion.layer));
