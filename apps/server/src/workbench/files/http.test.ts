// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";
import { AuthSessionId, AuthStandardClientScopes } from "@t3tools/contracts";
import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import { ProjectRepository } from "@t3tools/workbench-core";
import * as WorkbenchFiles from "./WorkbenchFiles.ts";
import { layer as httpLayer } from "./http.ts";

function openHandler(root: string) {
  const routes = httpLayer.pipe(
    Layer.provide(WorkbenchFiles.layerAt({ storageRoot: root })),
    Layer.provide(
      Layer.mock(ProjectRepository.ProjectRepository)({
        findById: () => Effect.succeed({ id: "proj-1" } as never),
      }),
    ),
    Layer.provide(
      Layer.succeed(WorkbenchFiles.WorkbenchFileTasks, {
        get: (taskId) =>
          taskId === "task-1"
            ? Effect.succeed({
                projectId: "proj-1",
                taskId,
                attemptId: "attempt-1",
                status: "launched" as const,
              })
            : Effect.fail(
                new WorkbenchFiles.WorkbenchFilesError({
                  code: "not_found",
                  message: "Unknown task",
                }),
              ),
        complete: () => Effect.void,
      }),
    ),
    Layer.provide(
      Layer.mock(EnvironmentAuth.EnvironmentAuth)({
        authenticateHttpRequest: (request) =>
          request.headers.cookie === "session=admin"
            ? Effect.succeed({
                sessionId: AuthSessionId.make("test-session"),
                subject: "user-1",
                method: "browser-session-cookie" as const,
                scopes: AuthStandardClientScopes,
              })
            : Effect.fail(
                new EnvironmentAuth.ServerAuthSessionCredentialValidationError({
                  cause: new Error("invalid session"),
                }),
              ),
      }),
    ),
  );
  return HttpRouter.toWebHandler(routes, { disableLogger: true });
}

describe("workbench file HTTP", () => {
  it("uploads authenticated bytes and reads and downloads them after closing and reopening the app", async () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "wb-http-"));
    const base = "http://localhost/api/workbench/projects/proj-1/materials";
    const first = openHandler(root);
    let materialId: string;
    try {
      expect((await first.handler(new Request(base))).status).toBe(401);
      const response = await first.handler(
        new Request(base, {
          method: "POST",
          headers: {
            cookie: "session=admin",
            "content-type": "text/plain",
            "x-workbench-filename": "notes.txt",
            "idempotency-key": "upload-1",
          },
          body: "durable actual bytes",
        }),
      );
      expect(response.status).toBe(201);
      const body = (await response.json()) as { material: { materialId: string } };
      materialId = body.material.materialId;
      expect(JSON.stringify(body)).not.toContain(root);
    } finally {
      await first.dispose();
    }
    const second = openHandler(root);
    try {
      const response = await second.handler(
        new Request(`${base}/${materialId}/download`, { headers: { cookie: "session=admin" } }),
      );
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("durable actual bytes");
      expect(response.headers.get("content-disposition")).toContain("attachment");
    } finally {
      await second.dispose();
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });
});
