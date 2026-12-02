import {
  AuthAccessReadScope,
  AuthSettingsWriteScope,
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
} from "@t3tools/contracts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { WorkbenchActor } from "@t3tools/workbench-adapters";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import {
  ORGANIZATION_ROUTE,
  ROLE_MEMORY_ROUTE,
  ROLE_PROMPT_ROUTE,
  SaveOrganizationRequest,
  SaveRoleMemoryRequest,
  SaveRolePromptRequest,
} from "@t3tools/contracts/workbenchOrganization";
import { layerAuthenticatedAdmin, WorkbenchAdminScopes } from "./auth.ts";
import * as ServerHttp from "../http.ts";
import * as OrganizationService from "./OrganizationService.ts";

const json = (body: unknown, status = 200) =>
  HttpServerResponse.jsonUnsafe(body, {
    status,
    headers: { "cache-control": "no-store" },
  });

const respond = (error: OrganizationService.OrganizationRequestError) =>
  (error.status === 500
    ? Effect.logError("Organization storage failed", error.cause)
    : Effect.void
  ).pipe(Effect.as(json({ error: error.error }, error.status)));

const respondMemoryStorageError = ({
  teamId,
  nodeId,
  cause,
}: OrganizationService.RoleMemoryStorageError) =>
  Effect.logError("Role memory storage failed", cause).pipe(
    Effect.annotateLogs(nodeId === undefined ? { teamId } : { teamId, nodeId }),
    Effect.as(
      json(
        {
          error: {
            code: "internal_error",
            message: "The organization could not be read or saved.",
          },
        },
        500,
      ),
    ),
  );

const revisionNumber = (value: string) => (/^\d+$/.test(value) ? Number(value) : Number.NaN);
const invalidRevision = () =>
  json({ error: { code: "invalid_request", message: "The revision is invalid." } }, 400);

const get = Effect.gen(function* () {
  const { subject, localReviewerId } = yield* WorkbenchActor.WorkbenchActor;
  const { teamId } = yield* HttpRouter.params;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const service = yield* OrganizationService.OrganizationService;
  const revision = new URL(request.url, "http://workbench").searchParams.get("revision");
  if (revision === null) {
    const stored = yield* service.load(teamId!, subject);
    return json(
      localReviewerId === undefined ? stored : { ...stored, defaultReviewerId: localReviewerId },
    );
  }
  const number = revisionNumber(revision);
  if (!Number.isSafeInteger(number)) return invalidRevision();
  const stored = yield* service.loadRevision(teamId!, number, subject);
  return stored
    ? json(stored)
    : json(
        { error: { code: "not_found", message: "The organization revision was not found." } },
        404,
      );
}).pipe(
  Effect.catchTags({
    OrganizationRequestError: respond,
    RoleMemoryStorageError: respondMemoryStorageError,
  }),
);

const people = Effect.gen(function* () {
  const actor = yield* WorkbenchActor.WorkbenchActor;
  const { subject } = actor;
  const reviewerId = actor.reviewerId ?? subject;
  const { teamId } = yield* HttpRouter.params;
  const service = yield* OrganizationService.OrganizationService;
  const stored = yield* service.load(teamId!, subject);
  const ids = new Set([reviewerId]);
  const scopes = yield* WorkbenchAdminScopes;
  if (scopes.includes(AuthAccessReadScope)) {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const sessions = yield* auth.listSessions().pipe(
      Effect.mapError(
        (cause) =>
          new OrganizationService.OrganizationRequestError({
            status: 503,
            error: {
              code: "internal_error",
              message: "The reviewer directory could not be loaded.",
            },
            cause,
          }),
      ),
    );
    for (const session of sessions) {
      if (
        [AuthSettingsWriteScope, AuthOrchestrationReadScope, AuthOrchestrationOperateScope].every(
          (scope) => session.scopes.includes(scope),
        )
      )
        ids.add(yield* auth.workbenchReviewerId(session));
    }
  }
  for (const { assignee } of stored.organization.nodes) {
    if (assignee?.kind === "person") ids.add(assignee.personId);
  }
  return json({ people: [...ids].map((id) => ({ id, name: id === reviewerId ? "我" : id })) });
}).pipe(Effect.catchTags({ OrganizationRequestError: respond }));

function decodeBody<Value, DecodeError>(
  request: HttpServerRequest.HttpServerRequest,
  decode: (value: unknown) => Effect.Effect<Value, DecodeError>,
) {
  return request.json.pipe(
    Effect.flatMap(decode),
    Effect.mapError(
      () =>
        new OrganizationService.OrganizationRequestError({
          status: 400,
          error: { code: "invalid_request", message: "The organization request body is invalid." },
        }),
    ),
  );
}

const put = Effect.gen(function* () {
  const { subject } = yield* WorkbenchActor.WorkbenchActor;
  const { teamId } = yield* HttpRouter.params;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const input = yield* decodeBody(request, Schema.decodeUnknownEffect(SaveOrganizationRequest));
  const service = yield* OrganizationService.OrganizationService;
  return json(yield* service.save({ ...input, teamId: teamId! }, subject));
}).pipe(Effect.catchTags({ OrganizationRequestError: respond }));

const putPrompt = Effect.gen(function* () {
  const { subject } = yield* WorkbenchActor.WorkbenchActor;
  const { teamId, nodeId } = yield* HttpRouter.params;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const input = yield* decodeBody(request, Schema.decodeUnknownEffect(SaveRolePromptRequest));
  const service = yield* OrganizationService.OrganizationService;
  const result = yield* service.saveRolePrompt(
    { ...input, teamId: teamId!, nodeId: nodeId! },
    subject,
  );
  switch (result.kind) {
    case "saved":
      return json(result.stored);
    case "promptChanged":
      return json(
        {
          error: {
            code: "prompt_conflict",
            message: "The role prompt changed since you opened this revision.",
            currentRevision: result.currentRevision,
            currentPrompt: result.currentPrompt,
          },
        },
        409,
      );
    case "requestReused":
      return json(
        {
          error: {
            code: "request_conflict",
            message: "This prompt save request ID was already used with different content.",
          },
        },
        409,
      );
    case "teamMissing":
      return json({ error: { code: "not_found", message: "The team was not found." } }, 404);
  }
}).pipe(
  Effect.catchTags({
    OrganizationRequestError: respond,
    RolePromptStorageError: ({ teamId, nodeId }) =>
      Effect.logError("Role prompt storage failed").pipe(
        Effect.annotateLogs({ teamId, nodeId }),
        Effect.as(
          json(
            {
              error: {
                code: "internal_error",
                message: "The organization could not be read or saved.",
              },
            },
            500,
          ),
        ),
      ),
  }),
);

const roleNotFound = () =>
  json({ error: { code: "not_found", message: "The role was not found." } }, 404);

const getMemory = Effect.gen(function* () {
  const { subject } = yield* WorkbenchActor.WorkbenchActor;
  const { teamId, nodeId } = yield* HttpRouter.params;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const service = yield* OrganizationService.OrganizationService;
  const cursor = new URL(request.url, "http://workbench").searchParams.get("beforeRevision");
  const beforeRevision = cursor === null ? undefined : revisionNumber(cursor);
  if (beforeRevision !== undefined && !Number.isSafeInteger(beforeRevision))
    return invalidRevision();
  const memory = yield* beforeRevision === undefined
    ? service.loadRoleMemory(teamId!, nodeId!, subject)
    : service.loadRoleMemoryHistory(teamId!, nodeId!, subject, beforeRevision);
  return memory ? json(memory) : roleNotFound();
}).pipe(Effect.catchTags({ RoleMemoryStorageError: respondMemoryStorageError }));

const putMemory = Effect.gen(function* () {
  const { subject } = yield* WorkbenchActor.WorkbenchActor;
  const { teamId, nodeId } = yield* HttpRouter.params;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const input = yield* decodeBody(request, Schema.decodeUnknownEffect(SaveRoleMemoryRequest));
  const service = yield* OrganizationService.OrganizationService;
  const result = yield* service.saveRoleMemory({
    ...input,
    teamId: teamId!,
    nodeId: nodeId!,
    actor: subject,
  });
  switch (result.kind) {
    case "saved":
      return json({ stored: result.stored, memory: result.memory });
    case "roleMissing":
      return roleNotFound();
    case "requestReused":
      return json(
        {
          error: {
            code: "request_conflict",
            message: "This memory request ID was already used with different content.",
          },
        },
        409,
      );
    case "memoryChanged":
      return json(
        {
          error: {
            code: "memory_conflict",
            message: "The role memory changed since you opened this revision.",
            currentRevision: result.current?.revision ?? 0,
            currentMemory: result.current?.content ?? null,
          },
        },
        409,
      );
  }
}).pipe(
  Effect.catchTags({
    OrganizationRequestError: respond,
    RoleMemoryStorageError: respondMemoryStorageError,
  }),
);

const organizationImpact = Effect.gen(function* () {
  const { subject } = yield* WorkbenchActor.WorkbenchActor;
  const { teamId } = yield* HttpRouter.params;
  const service = yield* OrganizationService.OrganizationService;
  yield* service.load(teamId!, subject);
  return json(yield* service.impact({ teamId: teamId! }));
}).pipe(Effect.catchTags({ OrganizationRequestError: respond }));

const agentImpact = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const query = new URL(request.url, "http://workbench").searchParams;
  const instanceId = query.get("instanceId");
  const modelId = query.get("modelId");
  if (!instanceId?.trim() || (modelId !== null && !modelId.trim()))
    return json({ error: { code: "invalid_request", message: "An instance is required." } }, 400);
  const service = yield* OrganizationService.OrganizationService;
  return json(yield* service.impact({ instanceId, ...(modelId === null ? {} : { modelId }) }));
}).pipe(Effect.catchTags({ OrganizationRequestError: respond }));

export const layer = HttpRouter.addAll([
  HttpRouter.route("GET", ORGANIZATION_ROUTE, get),
  HttpRouter.route("GET", `${ORGANIZATION_ROUTE}/people`, people),
  HttpRouter.route("GET", `${ORGANIZATION_ROUTE}/impact`, organizationImpact),
  HttpRouter.route("GET", "/api/workbench/configuration-impact", agentImpact),
  HttpRouter.route("PUT", ORGANIZATION_ROUTE, put),
  HttpRouter.route("PUT", ROLE_PROMPT_ROUTE, putPrompt),
  HttpRouter.route("GET", ROLE_MEMORY_ROUTE, getMemory),
  HttpRouter.route("PUT", ROLE_MEMORY_ROUTE, putMemory),
]).pipe(
  Layer.provide(layerAuthenticatedAdmin),
  HttpRouter.provideRequest(OrganizationService.layer),
  Layer.provide(ServerHttp.layerApiBodyLimit),
);
