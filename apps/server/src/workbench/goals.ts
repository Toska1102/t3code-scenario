import { WorkbenchActor } from "@t3tools/workbench-adapters";
import {
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
  RequestWorkbenchGoalAdjustment,
  RequestWorkbenchTaskChange,
  CancelWorkbenchTaskChange,
  ConfirmWorkbenchTaskChange,
  SendWorkbenchDirectGoalMessage,
  SubmitWorkbenchGoal,
  ReadWorkbenchGoalEvidence,
  CreateWorkbenchGoalDraft,
  StartWorkbenchGoal,
  WorkbenchGoalDraft,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { decodeWorkbenchBody } from "./workbenchRequest.ts";
import {
  layerAuthenticatedTaskReader,
  layerAuthenticatedExecutionAdmin,
  WorkbenchAdminScopes,
} from "./auth.ts";
import { failEnvironmentScopeRequired } from "../auth/http.ts";
import { GoalError } from "@t3tools/workbench-core/goal-persistence";
import { WorkbenchGoals } from "./WorkbenchGoals.ts";
import { goalLayer as goalDeletion } from "./deletionRoutes.ts";

const json = (body: unknown, status = 200) =>
  HttpServerResponse.jsonUnsafe(body, { status, headers: { "cache-control": "no-store" } });
const respond = ({ code, message, currentPlanVersionId, status }: GoalError) =>
  json({ error: { code, message, ...(currentPlanVersionId && { currentPlanVersionId }) } }, status);
const authorizeMaterials = Effect.fn("WorkbenchGoalsHttp.authorizeMaterials")(function* (
  materialIds: readonly string[] | undefined,
) {
  const scopes = yield* WorkbenchAdminScopes;
  const missing = [
    AuthFilesystemReadScope,
    AuthFilesystemWriteScope,
    AuthOrchestrationReadScope,
    AuthOrchestrationOperateScope,
  ].find((required) => !scopes.includes(required));
  if (materialIds?.length && missing) return yield* failEnvironmentScopeRequired(missing);
  return { allowMaterials: missing === undefined };
});
const body = Effect.fn("WorkbenchGoalsHttp.body")(function* <Value, Encoded>(
  schema: Schema.Codec<Value, Encoded>,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (new URL(request.url, "http://localhost").search)
    return yield* new GoalError({
      status: 400,
      code: "invalid_request",
      message: "Goal routes do not accept target overrides or query parameters.",
    });
  return yield* decodeWorkbenchBody(schema).pipe(
    Effect.mapError(
      () =>
        new GoalError({
          status: 400,
          code: "invalid_request",
          message: "Invalid goal request. Node and thread targets are resolved by the server only.",
        }),
    ),
  );
});

const submit = Effect.gen(function* () {
  const { subject } = yield* WorkbenchActor.WorkbenchActor;
  const { projectId } = yield* HttpRouter.params;
  const input = yield* body(SubmitWorkbenchGoal);
  const access = yield* authorizeMaterials(input.materialIds);
  return json(yield* (yield* WorkbenchGoals).submit(projectId!, subject, input, access));
}).pipe(Effect.catchTags({ GoalError: (error) => Effect.succeed(respond(error)) }));
const createDraft = Effect.gen(function* () {
  const { subject } = yield* WorkbenchActor.WorkbenchActor;
  const { projectId } = yield* HttpRouter.params;
  const input = yield* body(CreateWorkbenchGoalDraft);
  const access = yield* authorizeMaterials(input.materialIds);
  return json(yield* (yield* WorkbenchGoals).createDraft(projectId!, subject, input, access));
}).pipe(Effect.catchTags({ GoalError: (error) => Effect.succeed(respond(error)) }));
const updateDraft = Effect.gen(function* () {
  const { projectId, taskId } = yield* HttpRouter.params;
  const input = yield* body(WorkbenchGoalDraft);
  const access = yield* authorizeMaterials(input.materialIds);
  return json(yield* (yield* WorkbenchGoals).updateDraft(projectId!, taskId!, input, access));
}).pipe(Effect.catchTags({ GoalError: (error) => Effect.succeed(respond(error)) }));
const preview = Effect.gen(function* () {
  const { projectId, taskId } = yield* HttpRouter.params;
  yield* (yield* WorkbenchGoals).preview(projectId!, taskId!);
  return json({ taskId }, 202);
}).pipe(Effect.catchTags({ GoalError: (error) => Effect.succeed(respond(error)) }));
const start = Effect.gen(function* () {
  const { subject } = yield* WorkbenchActor.WorkbenchActor;
  const { projectId, taskId } = yield* HttpRouter.params;
  const input = yield* body(StartWorkbenchGoal);
  return json(yield* (yield* WorkbenchGoals).start(projectId!, taskId!, subject, input), 202);
}).pipe(Effect.catchTags({ GoalError: (error) => Effect.succeed(respond(error)) }));
/** GET goal reads accept no target overrides; only a plan read may name its version. */
const goalReadQuery = Effect.fn("WorkbenchGoalsHttp.readQuery")(function* (
  kind: "goal" | "plan" | "round",
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const query = new URL(request.url, "http://localhost").searchParams;
  const versionId = query.get("versionId");
  if (query.size > 0 && (kind !== "plan" || query.size !== 1 || !versionId))
    return yield* new GoalError({
      status: 400,
      code: "invalid_request",
      message: "Goal routes do not accept target overrides or query parameters.",
    });
  return kind === "plan" ? (versionId ?? undefined) : undefined;
});
const read = Effect.fn("WorkbenchGoalsHttp.read")(
  function* (kind: "goal" | "plan") {
    const versionId = yield* goalReadQuery(kind);
    const { projectId, taskId } = yield* HttpRouter.params;
    const goals = yield* WorkbenchGoals;
    return json(
      kind === "plan"
        ? yield* goals.pinnedPlan(projectId!, taskId!, versionId)
        : yield* goals.get(projectId!, taskId!),
    );
  },
  Effect.catchTags({ GoalError: (error) => Effect.succeed(respond(error)) }),
);
const readRound = Effect.gen(function* () {
  yield* goalReadQuery("round");
  const { projectId, taskId, roundId } = yield* HttpRouter.params;
  return json(yield* (yield* WorkbenchGoals).round(projectId!, taskId!, roundId!));
}).pipe(Effect.catchTags({ GoalError: (error) => Effect.succeed(respond(error)) }));
const message = Effect.gen(function* () {
  const { subject } = yield* WorkbenchActor.WorkbenchActor;
  const { projectId, taskId } = yield* HttpRouter.params;
  const input = yield* body(SendWorkbenchDirectGoalMessage);
  const goals = yield* WorkbenchGoals;
  const task = yield* goals.get(projectId!, taskId!);
  const access = yield* authorizeMaterials([
    ...(task.materialIds ?? []),
    ...(input.materialIds ?? []),
  ]);
  return json(yield* goals.message(projectId!, taskId!, subject, input, access));
}).pipe(Effect.catchTags({ GoalError: (error) => Effect.succeed(respond(error)) }));

const adjust = Effect.gen(function* () {
  const { subject } = yield* WorkbenchActor.WorkbenchActor;
  const { projectId, taskId } = yield* HttpRouter.params;
  const input = yield* body(RequestWorkbenchGoalAdjustment);
  const access = yield* authorizeMaterials(undefined);
  return json(
    yield* (yield* WorkbenchGoals).adjust(projectId!, taskId!, subject, input, access),
    202,
  );
}).pipe(
  Effect.catchTags({
    GoalError: (error) => Effect.succeed(respond(error)),
    GoalAdjustmentRejection: ({ code, message }) =>
      Effect.succeed(json({ error: { code, message } }, code === "not_executable" ? 422 : 409)),
  }),
);

const changeTask = Effect.gen(function* () {
  const { subject } = yield* WorkbenchActor.WorkbenchActor;
  const { projectId, taskId } = yield* HttpRouter.params;
  const input = yield* body(RequestWorkbenchTaskChange);
  const access = yield* authorizeMaterials([
    ...(input.materialIds ?? []),
    ...(input.planningMaterialIds ?? []),
  ]);
  return json(
    yield* (yield* WorkbenchGoals).changeTask(projectId!, taskId!, subject, input, access),
    202,
  );
}).pipe(Effect.catchTags({ GoalError: (error) => Effect.succeed(respond(error)) }));

const confirmTaskChange = Effect.gen(function* () {
  const { subject } = yield* WorkbenchActor.WorkbenchActor;
  const { projectId, taskId } = yield* HttpRouter.params;
  const input = yield* body(ConfirmWorkbenchTaskChange);
  return json(
    yield* (yield* WorkbenchGoals).confirmTaskChange(projectId!, taskId!, subject, input),
    202,
  );
}).pipe(Effect.catchTags({ GoalError: (error) => Effect.succeed(respond(error)) }));

const cancelTaskChange = Effect.gen(function* () {
  const { subject } = yield* WorkbenchActor.WorkbenchActor;
  const { projectId, taskId } = yield* HttpRouter.params;
  const input = yield* body(CancelWorkbenchTaskChange);
  return json(
    yield* (yield* WorkbenchGoals).cancelTaskChange(projectId!, taskId!, subject, input),
    202,
  );
}).pipe(Effect.catchTags({ GoalError: (error) => Effect.succeed(respond(error)) }));

const readEvidence = Effect.gen(function* () {
  const { subject } = yield* WorkbenchActor.WorkbenchActor;
  const { projectId, taskId } = yield* HttpRouter.params;
  const request = yield* body(ReadWorkbenchGoalEvidence);
  const scopes = yield* WorkbenchAdminScopes;
  const goals = yield* WorkbenchGoals;
  return json(
    yield* goals.readEvidence(projectId!, taskId!, subject, request, {
      allowMaterials: scopes.includes(AuthFilesystemReadScope),
    }),
  );
}).pipe(Effect.catchTags({ GoalError: (error) => Effect.succeed(respond(error)) }));

const retryDelivery = Effect.gen(function* () {
  const { projectId, taskId } = yield* HttpRouter.params;
  yield* (yield* WorkbenchGoals).retryDelivery(projectId!, taskId!);
  return json({ taskId }, 202);
}).pipe(Effect.catchTags({ GoalError: (error) => Effect.succeed(respond(error)) }));

export const layer = Layer.mergeAll(
  goalDeletion,
  HttpRouter.addAll([
    HttpRouter.route("POST", "/api/workbench/projects/:projectId/goals", submit),
    HttpRouter.route("POST", "/api/workbench/projects/:projectId/goals/drafts", createDraft),
    HttpRouter.route("POST", "/api/workbench/projects/:projectId/goals/:taskId/draft", updateDraft),
    HttpRouter.route("POST", "/api/workbench/projects/:projectId/goals/:taskId/preview", preview),
    HttpRouter.route("POST", "/api/workbench/projects/:projectId/goals/:taskId/start", start),
    HttpRouter.route("POST", "/api/workbench/projects/:projectId/goals/:taskId/messages", message),
    HttpRouter.route(
      "POST",
      "/api/workbench/projects/:projectId/goals/:taskId/adjustments",
      adjust,
    ),
    HttpRouter.route(
      "POST",
      "/api/workbench/projects/:projectId/goals/:taskId/task-changes",
      changeTask,
    ),
    HttpRouter.route(
      "POST",
      "/api/workbench/projects/:projectId/goals/:taskId/task-changes/confirm",
      confirmTaskChange,
    ),
    HttpRouter.route(
      "POST",
      "/api/workbench/projects/:projectId/goals/:taskId/task-changes/cancel",
      cancelTaskChange,
    ),
    HttpRouter.route(
      "POST",
      "/api/workbench/projects/:projectId/goals/:taskId/result/retry",
      retryDelivery,
    ),
  ]).pipe(Layer.provide(layerAuthenticatedExecutionAdmin)),
  HttpRouter.addAll([
    HttpRouter.route("GET", "/api/workbench/projects/:projectId/goals/:taskId", read("goal")),
    HttpRouter.route("GET", "/api/workbench/projects/:projectId/goals/:taskId/plan", read("plan")),
    HttpRouter.route(
      "GET",
      "/api/workbench/projects/:projectId/goals/:taskId/rounds/:roundId",
      readRound,
    ),
    HttpRouter.route(
      "POST",
      "/api/workbench/projects/:projectId/goals/:taskId/evidence/read",
      readEvidence,
    ),
  ]).pipe(Layer.provide(layerAuthenticatedTaskReader)),
);
