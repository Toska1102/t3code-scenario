import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as auth from "./auth.ts";
import * as Deletion from "./WorkbenchDeletion.ts";
import { WorkbenchGoals } from "./WorkbenchGoals.ts";

const remove = Effect.fn("WorkbenchDeletionHttp.remove")(
  function* <R>(
    kind: "team" | "project" | "goal" | "manual",
    cancelWaiting?: (
      projectId: string,
      taskId: string,
    ) => Effect.Effect<boolean, import("@t3tools/workbench-core/goal-persistence").GoalError, R>,
  ) {
    const { teamId, projectId, taskId } = yield* HttpRouter.params;
    const service = yield* Deletion.WorkbenchDeletion;
    const attempt = service.remove(
      kind === "team"
        ? { kind, id: teamId! }
        : kind === "project"
          ? { kind, id: projectId! }
          : { kind, id: taskId!, projectId: projectId! },
    );
    yield* attempt.pipe(
      Effect.catchIf(
        (error) => error.status === 409 && cancelWaiting !== undefined,
        (error) =>
          Effect.gen(function* () {
            if (!(yield* cancelWaiting!(projectId!, taskId!))) return yield* error;
            yield* attempt;
          }),
      ),
    );
    return HttpServerResponse.empty({ status: 204, headers: { "cache-control": "no-store" } });
  },
  Effect.catchTags({
    WorkbenchDeletionError: ({ status, message }) =>
      Effect.succeed(
        errorResponse(
          status,
          status === 404 ? "not_found" : status === 409 ? "active_execution" : "unavailable",
          message,
        ),
      ),
    GoalError: ({ status, code, message }) => Effect.succeed(errorResponse(status, code, message)),
  }),
);

const errorResponse = (status: number, code: string, message: string) =>
  HttpServerResponse.jsonUnsafe(
    { error: { code, message } },
    { status, headers: { "cache-control": "no-store" } },
  );

export const goalLayer = HttpRouter.addAll([
  HttpRouter.route(
    "DELETE",
    "/api/workbench/projects/:projectId/goals/:taskId",
    remove("goal", (projectId, taskId) =>
      Effect.flatMap(WorkbenchGoals, (goals) => goals.cancelWaiting(projectId, taskId)),
    ),
  ),
]).pipe(
  Layer.provide(auth.layerAuthenticatedExecutionAdmin),
  HttpRouter.provideRequest(Deletion.layer),
);

export const layer = Layer.mergeAll(
  HttpRouter.addAll([
    HttpRouter.route("DELETE", "/api/workbench/teams/:teamId", remove("team")),
    HttpRouter.route("DELETE", "/api/workbench/projects/:projectId", remove("project")),
  ]).pipe(Layer.provide(auth.layerAuthenticatedAdmin)),
  HttpRouter.addAll([
    HttpRouter.route(
      "DELETE",
      "/api/workbench/projects/:projectId/tasks/:taskId",
      remove("manual"),
    ),
  ]).pipe(Layer.provide(auth.layerAuthenticatedExecutionAdmin)),
).pipe(HttpRouter.provideRequest(Deletion.layer));
