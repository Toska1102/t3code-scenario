import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { AuthSessionId, AuthStandardClientScopes } from "@t3tools/contracts";
import { ProjectRepository } from "@t3tools/workbench-core";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as WorkbenchFiles from "./WorkbenchFiles.ts";
import * as Http from "./http.ts";
import type { WorkbenchMaterialActor } from "./workbenchMaterials.ts";

const owner = { kind: "workbench-admin", userId: "submitter" } as const;
const reviewer = { kind: "workbench-admin", userId: "reviewer" } as const;

const setup = Effect.gen(function* () {
  const filesystem = yield* FileSystem.FileSystem;
  const root = yield* filesystem.makeTempDirectoryScoped({ prefix: "workbench-file-access-" });
  const completed = new Set<string>();
  const context = yield* Layer.build(
    WorkbenchFiles.layerAt({ storageRoot: root }).pipe(
      Layer.provide(
        Layer.succeed(WorkbenchFiles.WorkbenchFileTasks, {
          get: (taskId) =>
            taskId === "task" || taskId === "other-task" || taskId === "foreign-task"
              ? Effect.succeed({
                  projectId: taskId === "foreign-task" ? "other-project" : "project",
                  taskId,
                  attemptId: "attempt",
                  ownerId: owner.userId,
                  status: completed.has(taskId) ? ("completed" as const) : ("launched" as const),
                })
              : Effect.fail(
                  new WorkbenchFiles.WorkbenchFilesError({
                    code: "not_found",
                    message: "Unknown task",
                  }),
                ),
          complete: (receipt) =>
            Effect.sync(() => {
              completed.add(receipt.taskId);
            }),
        }),
      ),
      Layer.provide(
        Layer.mock(ProjectRepository.ProjectRepository)({
          findById: (id) =>
            Effect.succeed(
              id === "project" || id === "other-project"
                ? {
                    id,
                    teamId: null,
                    name: id,
                    workDirectory: null,
                    createdAt: "2026-11-29T00:00:00Z",
                    updatedAt: "2026-11-29T00:00:00Z",
                    createdBy: owner.userId,
                    updatedBy: owner.userId,
                  }
                : null,
            ),
        }),
      ),
    ),
  );
  const files = yield* Effect.provide(WorkbenchFiles.WorkbenchFiles, context);
  const routes = Http.layer.pipe(
    Layer.provide(Layer.succeed(WorkbenchFiles.WorkbenchFiles, files)),
    Layer.provide(
      Layer.mock(EnvironmentAuth.EnvironmentAuth)({
        authenticateHttpRequest: (request) => {
          const subject = request.headers["x-test-admin"];
          return subject
            ? Effect.succeed({
                sessionId: AuthSessionId.make(`session-${subject}`),
                subject,
                method: "browser-session-cookie" as const,
                scopes: AuthStandardClientScopes,
              })
            : Effect.fail(
                new EnvironmentAuth.ServerAuthSessionCredentialValidationError({
                  cause: new Error("Unauthenticated"),
                }),
              );
        },
      }),
    ),
  );
  const web = yield* Effect.acquireRelease(
    Effect.sync(() => HttpRouter.toWebHandler(routes, { disableLogger: true })),
    (handler) => Effect.promise(handler.dispose),
  );
  const request = (path: string, userId?: string, body?: unknown) =>
    Effect.promise(() =>
      web.handler(
        new Request(`http://localhost/api/workbench/projects/${path}`, {
          method: body === undefined ? "GET" : "POST",
          headers: {
            ...(userId === undefined ? {} : { "x-test-admin": userId }),
            "content-type": "application/json",
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      ),
    );
  const stage = (name: string, actor: WorkbenchMaterialActor = owner, projectId = "project") =>
    files.stage({
      scope: { kind: "project", projectId },
      actor,
      file: { name, mimeType: "text/plain", bytes: new TextEncoder().encode(name) },
    });
  return { files, request, stage };
});

it.effect("lets other admins download only artifacts pinned to the authorized task", () =>
  Effect.gen(function* () {
    const { files, request, stage } = yield* setup;
    const pinned = yield* stage("pinned.txt");
    const staged = yield* stage("private.txt");
    const foreign = yield* stage("foreign.txt", owner, "other-project");
    yield* files.capture({
      projectId: "project",
      taskId: "task",
      actor: owner,
      materialIds: [pinned.materialId],
    });
    yield* files.remove({ projectId: "project", actor: owner, materialId: pinned.materialId });

    expect(
      (yield* request(`project/tasks/task/materials/${pinned.materialId}/download`)).status,
    ).toBe(401);
    for (const userId of [reviewer.userId, "deputy"]) {
      expect((yield* request(`project/materials/${staged.materialId}`, userId)).status).toBe(404);
      expect(
        (yield* request(`project/tasks/task/materials/${staged.materialId}`, userId)).status,
      ).toBe(404);
      expect(
        (yield* request(`project/tasks/other-task/materials/${pinned.materialId}`, userId)).status,
      ).toBe(404);
      expect(
        (yield* request(`other-project/tasks/task/materials/${pinned.materialId}`, userId)).status,
      ).toBe(404);
      expect(
        (yield* request(`project/tasks/foreign-task/materials/${foreign.materialId}`, userId))
          .status,
      ).toBe(404);
      expect(
        (yield* request("project/tasks/task/materials", userId, {
          materialIds: [staged.materialId],
        })).status,
      ).toBe(404);
      expect(
        (yield* request("project/tasks/task/materials", userId, {
          materialIds: [foreign.materialId],
        })).status,
      ).toBe(404);
      const response = yield* request(
        `project/tasks/task/materials/${pinned.materialId}/download`,
        userId,
      );
      expect(response.status).toBe(200);
      expect(yield* Effect.promise(() => response.text())).toBe("pinned.txt");
    }
    const reviewerMaterial = yield* stage("reviewer.txt", reviewer);
    expect(
      (yield* files.list({ projectId: "project", actor: reviewer })).map(
        (material) => material.materialId,
      ),
    ).toEqual([reviewerMaterial.materialId]);
    expect(
      (yield* request(`project/materials/${reviewerMaterial.materialId}`, owner.userId)).status,
    ).toBe(404);
    expect((yield* request(`project/materials/${staged.materialId}`, owner.userId)).status).toBe(
      200,
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);
