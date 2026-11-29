import {
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
} from "@t3tools/contracts";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as WorkbenchFiles from "./WorkbenchFiles.ts";
import { workbenchFileOwnerId } from "./fileOwner.ts";

const BASE = "/api/workbench/projects/:projectId";
const HEADERS = { "cache-control": "private, no-store", "x-content-type-options": "nosniff" };
const refusal = (status: number, code: string) =>
  HttpServerResponse.jsonUnsafe({ error: { code, message: code } }, { status, headers: HEADERS });
const CaptureBody = Schema.Struct({
  materialIds: Schema.Array(Schema.String).check(Schema.isMaxLength(20)),
});

const handle = Effect.fn("WorkbenchFilesHttp.handle")(
  function* (
    operation: "list" | "upload" | "read" | "download" | "remove" | "capture" | "result" | "retry",
  ) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const authenticated = yield* auth.authenticateHttpRequest(request).pipe(Effect.option);
    if (authenticated._tag === "None") return refusal(401, "unauthenticated");
    const session = authenticated.value;
    const mutates = ["upload", "remove", "capture", "retry"].includes(operation);
    const required = [
      AuthSettingsWriteScope,
      AuthOrchestrationReadScope,
      AuthFilesystemReadScope,
      ...(mutates ? [AuthOrchestrationOperateScope, AuthFilesystemWriteScope] : []),
    ];
    if (!required.every((scope) => session.scopes.includes(scope)))
      return refusal(403, "scope_required");
    const files = yield* WorkbenchFiles.WorkbenchFiles;
    const params = yield* HttpRouter.params;
    const projectId = params.projectId ?? "";
    const taskId = params.taskId;
    const actor = {
      kind: "workbench-admin",
      userId: workbenchFileOwnerId(session.subject),
    } as const;
    const scope = { projectId, actor, ...(taskId === undefined ? {} : { taskId }) };
    const json = (body: unknown, status = 200) =>
      HttpServerResponse.jsonUnsafe(body, { status, headers: HEADERS });

    if (operation === "upload") {
      const length = request.headers["content-length"];
      if (length !== undefined && (!/^\d+$/.test(length) || Number(length) > files.maxUploadBytes))
        return refusal(413, "file_too_large");
      const uploadId = request.headers["idempotency-key"];
      if (!uploadId) return refusal(400, "upload_id_required");
      const name = yield* Effect.try({
        try: () => decodeURIComponent(request.headers["x-workbench-filename"] ?? ""),
        catch: () =>
          new WorkbenchFiles.WorkbenchFilesError({ code: "invalid", message: "非法的文件名。" }),
      });
      const bytes = yield* request.arrayBuffer.pipe(
        Effect.map((buffer) => new Uint8Array(buffer)),
        Effect.provideService(
          HttpIncomingMessage.MaxBodySize,
          ByteSize.bytes(files.maxUploadBytes),
        ),
        Effect.mapError(
          () =>
            new WorkbenchFiles.WorkbenchFilesError({
              code: "invalid",
              message: "无法读取上传内容。",
            }),
        ),
      );
      const previousMaterialId = request.headers["x-workbench-replaces"];
      const staged = yield* files.stage({
        scope: { kind: "project", projectId },
        actor,
        uploadId,
        ...(previousMaterialId === undefined ? {} : { previousMaterialId }),
        file: { name, mimeType: request.headers["content-type"] ?? "", bytes },
      });
      const { absolutePath: _, ...material } = staged;
      return json({ material }, 201);
    }
    if (operation === "list") return json({ materials: yield* files.list(scope) });
    if (operation === "result")
      return json(yield* files.result({ ...scope, taskId: taskId ?? "" }));
    if (operation === "retry") return json(yield* files.retry({ ...scope, taskId: taskId ?? "" }));
    if (operation === "capture") {
      const body = yield* request.json.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(CaptureBody)),
        Effect.mapError(
          () =>
            new WorkbenchFiles.WorkbenchFilesError({
              code: "invalid",
              message: "非法的材料引用。",
            }),
        ),
      );
      yield* files.capture({ ...scope, taskId: taskId ?? "", materialIds: body.materialIds });
      return json({ captured: true });
    }
    const materialId = params.materialId ?? "";
    if (operation === "remove") {
      yield* files.remove({ ...scope, materialId });
      return HttpServerResponse.empty({ status: 204, headers: HEADERS });
    }
    const material = yield* files.read({ ...scope, materialId });
    return HttpServerResponse.uint8Array(material.bytes, {
      contentType: material.mimeType,
      headers: {
        ...HEADERS,
        "access-control-expose-headers": "content-disposition",
        "content-disposition": `${operation === "download" ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(material.name)}`,
        "content-security-policy": "sandbox; default-src 'none'",
      },
    });
  },
  Effect.catchTags({
    WorkbenchFilesError: (error) =>
      Effect.succeed(
        HttpServerResponse.jsonUnsafe(
          { error: { code: error.code, message: error.message } },
          {
            status: { invalid: 400, not_found: 404, conflict: 409, unavailable: 503 }[error.code],
            headers: HEADERS,
          },
        ),
      ),
  }),
);

export const layer = HttpRouter.addAll(
  Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const files = yield* WorkbenchFiles.WorkbenchFiles;
    const route = (
      method: "GET" | "POST" | "DELETE",
      path: string,
      operation: Parameters<typeof handle>[0],
    ) =>
      HttpRouter.route(
        method,
        `${BASE}${path}`,
        handle(operation).pipe(
          Effect.provideService(EnvironmentAuth.EnvironmentAuth, auth),
          Effect.provideService(WorkbenchFiles.WorkbenchFiles, files),
        ),
      );
    return [
      route("GET", "/materials", "list"),
      route("POST", "/materials", "upload"),
      route("GET", "/materials/:materialId", "read"),
      route("GET", "/materials/:materialId/download", "download"),
      route("DELETE", "/materials/:materialId", "remove"),
      route("POST", "/tasks/:taskId/materials", "capture"),
      route("GET", "/tasks/:taskId/materials/:materialId", "read"),
      route("GET", "/tasks/:taskId/materials/:materialId/download", "download"),
      route("GET", "/tasks/:taskId/result", "result"),
      route("POST", "/tasks/:taskId/result/retry", "retry"),
    ];
  }),
);
