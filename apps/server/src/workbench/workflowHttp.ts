import {
  AUTH_REQUEST_REPLAY_SCOPE_HEADER,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  FirstDispatchRequest,
  ManualDispatchRequest,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import {
  isObject,
  isRevision,
  isWorkflowDraft,
} from "../../../../packages/workbench-contracts/src/workflow/api.ts";
import * as WorkbenchWorkflows from "./WorkbenchWorkflows.ts";
import * as ManualDispatch from "./ManualDispatch.ts";

const json = (body: unknown, status = 200) =>
  HttpServerResponse.jsonUnsafe(body, { status, headers: { "cache-control": "no-store" } });
const invalid = () =>
  json({ error: { code: "invalid_request", message: "工作流请求格式无效。" } }, 400);
const encodeReplayIdentity = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const decodeManualDispatchRequest = Schema.decodeUnknownResult(ManualDispatchRequest, {
  onExcessProperty: "error",
});

const decodeFirstDispatchRequest = Schema.decodeUnknownResult(FirstDispatchRequest, {
  onExcessProperty: "error",
});
const dispatchUnavailable = () =>
  json(
    { error: { code: "dispatch.unavailable", message: "Manual dispatch is unavailable." } },
    503,
  );
const dispatchResponse = <A>(operation: Effect.Effect<A, ManualDispatch.ManualDispatchError>) =>
  operation.pipe(
    Effect.map((result) => json(result)),
    Effect.catch(({ code, message, taskId, stepId, repair, status }) =>
      Effect.succeed(json({ error: { code, message, taskId, stepId, repair } }, status)),
    ),
  );
const operateScopeRequired = () =>
  json(
    {
      error: {
        code: "scope_required",
        requiredScope: AuthOrchestrationOperateScope,
        message: "当前会话没有派发执行权限。",
      },
    },
    403,
  );

const handle = Effect.fn("workbench.workflows.http")(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const admitted = yield* auth.authenticateHttpRequest(request).pipe(Effect.result);
  if (admitted._tag === "Failure") {
    const credential = EnvironmentAuth.isServerAuthCredentialError(admitted.failure);
    return json(
      {
        error: {
          code: credential ? "unauthenticated" : "authentication_failed",
          message: credential ? "请先登录。" : "暂时无法验证身份。",
        },
      },
      credential ? 401 : 500,
    );
  }
  const session = admitted.success;
  const expectedScope = request.headers[AUTH_REQUEST_REPLAY_SCOPE_HEADER];
  if (expectedScope !== undefined && expectedScope !== (yield* auth.requestReplayScope(session)))
    return json(
      { error: { code: "auth.replayScope.changed", message: "登录身份已更改。请刷新后继续。" } },
      409,
    );
  const scope = AuthSettingsWriteScope;
  if (!session.scopes.includes(scope))
    return json(
      {
        error: {
          code: "scope_required",
          requiredScope: scope,
          message: "当前会话没有此操作权限。",
        },
      },
      403,
    );
  const params = yield* HttpRouter.params;
  const projectId = params.projectId;
  const workflowId = params.workflowId;
  if (!projectId) return invalid();
  const url = new URL(request.url, "http://localhost");
  const path = url.pathname;
  const suffix = workflowId
    ? path.slice(
        path.indexOf("/workflows/") + "/workflows/".length + encodeURIComponent(workflowId).length,
      )
    : "";
  if (
    workflowId &&
    suffix === "/first-dispatch" &&
    (request.method === "GET" || request.method === "POST")
  ) {
    if (!session.scopes.includes(AuthOrchestrationOperateScope)) return operateScopeRequired();
    if (url.search) return invalid();
    const dispatcher = yield* Effect.serviceOption(ManualDispatch.ManualDispatch);
    if (Option.isNone(dispatcher)) return dispatchUnavailable();
    const scope = { projectId, workflowId };
    if (request.method === "GET")
      return yield* dispatchResponse(dispatcher.value.previewFirst(scope, session.subject));
    const parsed = yield* request.json.pipe(Effect.result);
    if (parsed._tag === "Failure") return invalid();
    const decoded = decodeFirstDispatchRequest(parsed.success);
    if (decoded._tag === "Failure") return invalid();
    if (decoded.success.reuse && !session.scopes.includes(AuthOrchestrationReadScope))
      return json(
        { error: { code: "scope_required", requiredScope: AuthOrchestrationReadScope } },
        403,
      );
    return yield* dispatchResponse(
      dispatcher.value.submitFirst(
        { ...scope, ...decoded.success },
        session.subject,
        `${session.subject}:${session.sessionId}`,
        EnvironmentAuth.requestReplayIdentity(session)[0] === "session"
          ? session.sessionId
          : undefined,
      ),
    );
  }
  let command: WorkbenchWorkflows.WorkflowCommand;
  if (request.method === "GET") {
    const source = /^\/versions\/([1-9]\d*)\/dispatch\/source$/.exec(suffix);
    if (workflowId && source) {
      if (!session.scopes.includes(AuthOrchestrationReadScope))
        return json(
          { error: { code: "scope_required", requiredScope: AuthOrchestrationReadScope } },
          403,
        );
      const taskId = url.searchParams.get("taskId");
      const version = Number(source[1]);
      if (!taskId || !isRevision(version)) return invalid();
      const dispatcher = yield* Effect.serviceOption(ManualDispatch.ManualDispatch);
      if (Option.isNone(dispatcher)) return json({ error: { code: "dispatch.unavailable" } }, 503);
      return yield* dispatcher.value
        .sourceMaterials({ projectId, workflowId, version, taskId }, session.subject)
        .pipe(
          Effect.map((materials) => json(materials)),
          Effect.catch((error) =>
            Effect.succeed(
              json({ error: { code: error.code, message: error.message } }, error.status),
            ),
          ),
        );
    }
    if (!workflowId) command = { action: "list", projectId };
    else if (!suffix) command = { action: "load", projectId, workflowId };
    else if (suffix === "/versions") {
      const before = url.searchParams.get("beforeVersion");
      if (before !== null && (!/^[1-9]\d*$/.test(before) || !isRevision(Number(before))))
        return invalid();
      command = {
        action: "history",
        projectId,
        workflowId,
        ...(before === null ? {} : { beforeVersion: Number(before) }),
      };
    } else {
      const match = /^\/versions\/(\d+)(?:\/(dispatch|form))?$/.exec(suffix);
      if (!match || !isRevision(Number(match[1]))) return invalid();
      command = {
        action: match[2] === "dispatch" ? "dispatch" : match[2] === "form" ? "form" : "version",
        projectId,
        workflowId,
        versionNumber: Number(match[1]),
      };
    }
  } else {
    const parsed = yield* request.json.pipe(Effect.result);
    if (parsed._tag === "Failure" || !isObject(parsed.success)) return invalid();
    const body = parsed.success;
    const dispatchVersion = /^\/versions\/([1-9]\d*)\/dispatch$/.exec(suffix);
    if (workflowId && request.method === "POST" && dispatchVersion) {
      if (!session.scopes.includes(AuthOrchestrationOperateScope)) return operateScopeRequired();
      if (url.search || !isRevision(Number(dispatchVersion[1]))) return invalid();
      const decoded = decodeManualDispatchRequest(body);
      if (decoded._tag === "Failure") return invalid();
      if (decoded.success.reuse && !session.scopes.includes(AuthOrchestrationReadScope))
        return json(
          { error: { code: "scope_required", requiredScope: AuthOrchestrationReadScope } },
          403,
        );
      const dispatcher = yield* Effect.serviceOption(ManualDispatch.ManualDispatch);
      if (Option.isNone(dispatcher)) return dispatchUnavailable();
      return yield* dispatchResponse(
        dispatcher.value.submit(
          { ...decoded.success, projectId, workflowId, version: Number(dispatchVersion[1]) },
          session.subject,
        ),
      );
    }
    if (!workflowId && request.method === "POST") {
      if (
        typeof body.submissionKey !== "string" ||
        !body.submissionKey.trim() ||
        body.submissionKey.length > 200 ||
        (body.description !== undefined && typeof body.description !== "string") ||
        (body.name !== undefined && typeof body.name !== "string") ||
        !Array.isArray(body.materials)
      )
        return invalid();
      const materials = [];
      for (const entry of body.materials) {
        if (!isObject(entry) || typeof entry.id !== "string" || typeof entry.fileName !== "string")
          return invalid();
        materials.push({ id: entry.id, fileName: entry.fileName });
      }
      command = {
        action: "create",
        projectId,
        input: {
          submissionKey: body.submissionKey,
          materials,
          ...(typeof body.name === "string" ? { name: body.name } : {}),
          ...(typeof body.description === "string" ? { description: body.description } : {}),
        },
      };
    } else if (workflowId && request.method === "POST" && suffix === "/revisions") {
      if (!isRevision(body.versionNumber) || !isRevision(body.revision)) return invalid();
      command = {
        action: "revise",
        projectId,
        workflowId,
        versionNumber: body.versionNumber,
        revision: body.revision,
      };
    } else if (
      workflowId &&
      ((request.method === "PUT" && !suffix) ||
        (request.method === "POST" && ["/confirm", "/generate"].includes(suffix)))
    ) {
      if (!isWorkflowDraft(body.draft) || body.draft.id !== workflowId) return invalid();
      command = {
        action: suffix === "/confirm" ? "confirm" : suffix === "/generate" ? "generate" : "save",
        projectId,
        workflowId,
        draft: body.draft,
      };
    } else return json({ error: { code: "not_found" } }, 404);
  }
  const service = yield* WorkbenchWorkflows.WorkbenchWorkflows;
  const replayIdentity = encodeReplayIdentity(EnvironmentAuth.requestReplayIdentity(session));
  const operation = service.execute(
    command,
    `${session.subject}:${session.sessionId}`,
    replayIdentity,
  );
  return yield* operation.pipe(
    Effect.map((body) => {
      const problems =
        isObject(body) && body.ok === false && Array.isArray(body.problems) ? body.problems : [];
      const codes = problems.filter(isObject).map((problem) => problem.code);
      return json(
        body,
        codes.some(
          (code) => code === "draft.revision.conflict" || code === "organization.revision.conflict",
        )
          ? 409
          : codes.includes("generator.unavailable")
            ? 503
            : codes.includes("generator.failed")
              ? 502
              : problems.length
                ? 422
                : 200,
      );
    }),
    Effect.catch((error) =>
      Effect.succeed(json({ error: { code: error.code, message: error.message } }, error.status)),
    ),
  );
});

const prefix = "/api/workbench/projects/:projectId/workflows";
const retiredResponse = Effect.succeed(
  json({ error: { code: "not_found", message: "Task workflows have been retired." } }, 404),
);

export const retiredLayer = Layer.mergeAll(
  HttpRouter.add("*", prefix, retiredResponse),
  HttpRouter.add("*", `${prefix}/*`, retiredResponse),
);

export const layer = Layer.mergeAll(
  HttpRouter.add("*", prefix, handle()),
  HttpRouter.add("*", `${prefix}/:workflowId`, handle()),
  HttpRouter.add("*", `${prefix}/:workflowId/*`, handle()),
).pipe(
  HttpRouter.provideRequest(
    Layer.mergeAll(
      Layer.effect(EnvironmentAuth.EnvironmentAuth, EnvironmentAuth.EnvironmentAuth),
      Layer.effect(WorkbenchWorkflows.WorkbenchWorkflows, WorkbenchWorkflows.WorkbenchWorkflows),
      Layer.effectContext(
        Effect.map(Effect.serviceOption(ManualDispatch.ManualDispatch), (service) =>
          Option.isSome(service)
            ? Context.make(ManualDispatch.ManualDispatch, service.value)
            : Context.empty(),
        ),
      ),
    ),
  ),
);
