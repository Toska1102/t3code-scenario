import { TaskDetailScope, TaskDetailSend, TaskDetailHistoryCursor } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as ServerHttp from "../http.ts";
import * as auth from "./auth.ts";
import * as TaskDetail from "./TaskDetail.ts";

const json = (body: unknown, status = 200) =>
  HttpServerResponse.jsonUnsafe(body, { status, headers: { "cache-control": "no-store" } });
const decodeScope = Schema.decodeUnknownEffect(TaskDetailScope);
const decodeCursor = Schema.decodeUnknownEffect(TaskDetailHistoryCursor);
const decodeSend = Schema.decodeUnknownEffect(TaskDetailSend, { onExcessProperty: "error" });
const cursorInteger = (value: string | null) =>
  value !== null && /^-?\d+$/.test(value) ? Number(value) : Number.NaN;
const route = Effect.fn("TaskDetailHttp.route")(
  function* (
    service: TaskDetail.TaskDetail["Service"],
    action: (
      service: TaskDetail.TaskDetail["Service"],
      projectId: string,
      taskId: string,
    ) => Effect.Effect<
      unknown,
      TaskDetail.TaskDetailError,
      HttpServerRequest.HttpServerRequest | HttpRouter.RouteContext
    >,
  ) {
    const { projectId, taskId } = yield* HttpRouter.params;
    return json(yield* action(service, projectId!, taskId!));
  },
  Effect.catchTags({
    TaskDetailError: (error) =>
      Effect.succeed(
        json({ error: { code: "task_detail_error", message: error.message } }, error.status),
      ),
  }),
);

const events = Effect.fn("TaskDetailHttp.events")(
  function* (service: TaskDetail.TaskDetail["Service"]) {
    const { projectId, taskId } = yield* HttpRouter.params;
    yield* service.version(projectId!, taskId!);
    return HttpServerResponse.stream(
      service.watch(projectId!, taskId!).pipe(
        Stream.map((event) => new TextEncoder().encode(`event: ${event}\ndata: {}\n\n`)),
        Stream.catch(() =>
          Stream.make(
            new TextEncoder().encode(
              'event: transport-error\ndata: {"message":"Event stream interrupted"}\n\n',
            ),
          ),
        ),
      ),
      {
        contentType: "text/event-stream",
        headers: { "cache-control": "no-store", "x-accel-buffering": "no" },
      },
    );
  },
  Effect.catchTags({
    TaskDetailError: (error) =>
      Effect.succeed(json({ error: { message: error.message } }, error.status)),
  }),
);

export const layer = Layer.unwrap(
  Effect.map(TaskDetail.TaskDetail, (service) =>
    HttpRouter.addAll(
      [
        HttpRouter.route(
          "GET",
          "/tasks",
          route(service, (service, projectId) => service.tasks(projectId)),
        ),
        HttpRouter.route(
          "GET",
          "/tasks/:taskId",
          route(service, (service, projectId, taskId) => service.snapshot(projectId, taskId)),
        ),
        HttpRouter.route(
          "GET",
          "/tasks/:taskId/workflow-version",
          route(service, (service, projectId, taskId) => service.version(projectId, taskId)),
        ),
        HttpRouter.route(
          "GET",
          "/tasks/:taskId/reviews/:stepId/:attempt/output",
          route(service, (service, projectId, taskId) =>
            Effect.gen(function* () {
              const { stepId, attempt } = yield* HttpRouter.params;
              const number = /^[1-9]\d*$/.test(attempt ?? "") ? Number(attempt) : NaN;
              if (!Number.isSafeInteger(number))
                return yield* new TaskDetail.TaskDetailError({
                  status: 400,
                  message: "Invalid review attempt",
                });
              return yield* service.reviewOutput(projectId, taskId, stepId!, number);
            }),
          ),
        ),
        HttpRouter.route(
          "GET",
          "/tasks/:taskId/execution/result",
          route(service, (service, projectId, taskId) => service.result(projectId, taskId)),
        ),
        HttpRouter.route(
          "GET",
          "/tasks/:taskId/messages",
          route(service, (service, projectId, taskId) =>
            Effect.gen(function* () {
              const request = yield* HttpServerRequest.HttpServerRequest;
              const url = new URL(request.url, "http://localhost");
              if (
                [...url.searchParams.keys()].some(
                  (key) =>
                    ![
                      "kind",
                      "stepId",
                      "attempt",
                      "stepIndex",
                      "afterPosition",
                      "binding",
                    ].includes(key),
                ) ||
                [...url.searchParams.keys()].some(
                  (key) => url.searchParams.getAll(key).length !== 1,
                )
              ) {
                return yield* new TaskDetail.TaskDetailError({
                  status: 400,
                  message: "Expected an exact conversation scope",
                });
              }
              const scope = yield* decodeScope({
                projectId,
                taskId,
                kind: url.searchParams.get("kind"),
                stepId: url.searchParams.get("stepId"),
              }).pipe(
                Effect.mapError(
                  () =>
                    new TaskDetail.TaskDetailError({
                      status: 400,
                      message: "Invalid conversation scope",
                    }),
                ),
              );
              const cursor =
                url.searchParams.has("stepIndex") ||
                url.searchParams.has("afterPosition") ||
                url.searchParams.has("binding")
                  ? yield* decodeCursor({
                      stepIndex: cursorInteger(url.searchParams.get("stepIndex")),
                      afterPosition: cursorInteger(url.searchParams.get("afterPosition")),
                      binding: url.searchParams.get("binding"),
                    }).pipe(
                      Effect.mapError(
                        () =>
                          new TaskDetail.TaskDetailError({
                            status: 400,
                            message: "Invalid history cursor",
                          }),
                      ),
                    )
                  : undefined;
              const attempt = url.searchParams.has("attempt")
                ? cursorInteger(url.searchParams.get("attempt"))
                : undefined;
              if (
                attempt !== undefined &&
                (scope.kind !== "step-thread" || !Number.isSafeInteger(attempt) || attempt < 1)
              )
                return yield* new TaskDetail.TaskDetailError({
                  status: 400,
                  message: "Invalid step attempt",
                });
              return yield* service.history(projectId, scope, cursor, attempt);
            }),
          ),
        ),
        HttpRouter.route(
          "POST",
          "/tasks/:taskId/messages",
          route(service, (service, projectId, taskId) =>
            Effect.gen(function* () {
              const request = yield* HttpServerRequest.HttpServerRequest;
              const body = yield* request.json.pipe(
                Effect.flatMap(decodeSend),
                Effect.mapError(
                  () =>
                    new TaskDetail.TaskDetailError({
                      status: 400,
                      message: "Expected message, requestId and exact scope",
                    }),
                ),
              );
              if (body.scope.taskId !== taskId)
                return yield* new TaskDetail.TaskDetailError({
                  status: 404,
                  message: "Task scope does not match route",
                });
              return yield* service.send(projectId, body.scope);
            }),
          ),
        ),
        HttpRouter.route("GET", "/tasks/:taskId/events", events(service)),
      ],
      { prefix: "/api/workbench/projects/:projectId" },
    ).pipe(
      Layer.provide(auth.layerAuthenticatedTaskReader),
      Layer.provide(ServerHttp.layerApiBodyLimit),
    ),
  ),
);
