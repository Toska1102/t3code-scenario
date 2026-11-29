// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { describe, expect, it } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";
import { AuthSessionId, AuthStandardClientScopes } from "@t3tools/contracts";
import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import { ProjectRepository } from "@t3tools/workbench-core";
import * as WorkbenchFiles from "./WorkbenchFiles.ts";
import { layer as httpLayer } from "./http.ts";
import { createWorkbenchDeliveryService } from "./workbenchDelivery.ts";

function openHandler(root: string, subject = "user-1", ownerId = subject) {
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
                ownerId,
                status: "launched" as const,
              })
            : Effect.fail(
                new WorkbenchFiles.WorkbenchFilesError({
                  code: "not_found",
                  message: "Unknown task",
                }),
              ),
        recover: () => Effect.succeed(undefined),
        complete: () => Effect.void,
      }),
    ),
    Layer.provide(
      Layer.mock(EnvironmentAuth.EnvironmentAuth)({
        authenticateHttpRequest: (request) => {
          if (request.headers.authorization === "Bearer test-admin")
            return Effect.succeed({
              sessionId: AuthSessionId.make(`session-${subject}`),
              subject,
              method: "bearer-access-token" as const,
              scopes: AuthStandardClientScopes,
            });
          return request.headers.cookie === "session=admin"
            ? Effect.succeed({
                sessionId: AuthSessionId.make("test-session"),
                subject,
                method: "browser-session-cookie" as const,
                scopes: AuthStandardClientScopes,
              })
            : Effect.fail(
                new EnvironmentAuth.ServerAuthSessionCredentialValidationError({
                  cause: new Error("invalid session"),
                }),
              );
        },
      }),
    ),
  );
  return HttpRouter.toWebHandler(routes, { disableLogger: true });
}

describe("workbench file HTTP", () => {
  it.each([undefined, "desktop-bootstrap", "one-time-token"])(
    "keeps desktop materials and task deliveries accessible to a paired administrator after restart (legacy owner: %s)",
    async (legacyOwner) => {
      const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "wb-http-owner-"));
      const base = "http://localhost/api/workbench/projects/proj-1";
      const headers = { authorization: "Bearer test-admin" };
      const desktop = openHandler(root, "desktop-bootstrap");
      let materialId: string;
      try {
        const upload = await desktop.handler(
          new Request(`${base}/materials`, {
            method: "POST",
            headers: {
              ...headers,
              "content-type": "text/plain",
              "x-workbench-filename": "notes.txt",
              "idempotency-key": "desktop-upload",
            },
            body: "desktop material bytes",
          }),
        );
        expect(upload.status).toBe(201);
        materialId = ((await upload.json()) as { material: { materialId: string } }).material
          .materialId;
        expect(
          (
            await desktop.handler(
              new Request(`${base}/tasks/task-1/materials`, {
                method: "POST",
                headers: { ...headers, "content-type": "application/json" },
                body: JSON.stringify({ materialIds: [materialId] }),
              }),
            )
          ).status,
        ).toBe(200);
        const delivery = createWorkbenchDeliveryService({ storageRoot: root });
        try {
          expect(
            delivery.saveFormalResult({
              projectId: "proj-1",
              taskId: "task-1",
              attemptId: "attempt-1",
              actor: { kind: "workbench-admin", userId: "desktop-bootstrap" },
              summary: "Desktop result",
              text: "Saved desktop delivery",
              files: [{ materialId }],
            }).receipt.state,
          ).toBe("saved");
        } finally {
          delivery.close();
        }
      } finally {
        await desktop.dispose();
      }
      if (legacyOwner !== undefined) {
        const legacy = new NodeSqlite.DatabaseSync(NodePath.join(root, "files.sqlite"));
        try {
          legacy.prepare("UPDATE materials SET owner_id = ?").run(legacyOwner);
          legacy.prepare("UPDATE deliveries SET owner_id = ?").run(legacyOwner);
        } finally {
          legacy.close();
        }
      }
      const browser = openHandler(root, "one-time-token", "desktop-bootstrap");
      try {
        const list = await browser.handler(new Request(`${base}/materials`, { headers }));
        expect(((await list.json()) as { materials: unknown[] }).materials).toMatchObject([
          { materialId },
        ]);
        const read = await browser.handler(
          new Request(`${base}/tasks/task-1/materials/${materialId}`, { headers }),
        );
        expect(read.status).toBe(200);
        expect(await read.text()).toBe("desktop material bytes");
        const result = await browser.handler(
          new Request(`${base}/tasks/task-1/result`, { headers }),
        );
        expect(result.status).toBe(200);
        expect(await result.json()).toMatchObject({
          receipt: { state: "saved", text: "Saved desktop delivery" },
        });
      } finally {
        await browser.dispose();
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    },
  );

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
      expect(response.headers.get("access-control-expose-headers")).toContain(
        "content-disposition",
      );
      expect(response.headers.get("content-disposition")).toContain("attachment");
    } finally {
      await second.dispose();
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });
});
