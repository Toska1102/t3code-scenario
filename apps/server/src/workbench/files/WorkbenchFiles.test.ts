// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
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
import { createWorkbenchDeliveryService, type WorkbenchDeliverySink } from "./workbenchDelivery.ts";
import type { WorkbenchMaterialActor } from "./workbenchMaterials.ts";

const owner = { kind: "workbench-admin", userId: "submitter" } as const;
const reviewer = { kind: "workbench-admin", userId: "reviewer" } as const;

const setup = (
  sink?: WorkbenchDeliverySink,
  recover: WorkbenchFiles.WorkbenchFileTasks["Service"]["recover"] = () =>
    Effect.succeed(undefined),
) =>
  Effect.gen(function* () {
    const filesystem = yield* FileSystem.FileSystem;
    const root = yield* filesystem.makeTempDirectoryScoped({ prefix: "workbench-file-access-" });
    const completed = new Set<string>();
    const context = yield* Layer.build(
      WorkbenchFiles.layerAt({ storageRoot: root, ...(sink ? { sink } : {}) }).pipe(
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
            recover,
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
    return { files, request, stage, root };
  });

it.effect("lets other admins download only artifacts pinned to the authorized task", () =>
  Effect.gen(function* () {
    const { files, request, stage } = yield* setup();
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

    for (const [taskId, materialId] of [
      ["task", staged.materialId],
      ["task", foreign.materialId],
      ["other-task", pinned.materialId],
    ] as const) {
      const denied = yield* files
        .finalize({
          projectId: "project",
          taskId,
          attemptId: "attempt",
          actor: reviewer,
          summary: "Cannot import another user's private material",
          files: [{ materialId }],
        })
        .pipe(Effect.flip);
      expect(denied.code).toBe("not_found");
    }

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

it.effect("lets other admins retry and read formal results without taking ownership", () =>
  Effect.gen(function* () {
    let failing = true;
    let unreadable = false;
    const { files, request, stage, root } = yield* setup({
      writeOnce: (path, content) => {
        if (failing) throw new Error("disk full");
        NodeFS.writeFileSync(path, content, { flag: "wx" });
      },
      readOrFail: (path) => {
        if (unreadable) throw new Error("temporarily unreadable");
        return NodeFS.readFileSync(path, "utf8");
      },
    });
    const output = yield* stage("result.txt");
    const pending = yield* files.finalize({
      projectId: "project",
      taskId: "task",
      attemptId: "attempt",
      actor: owner,
      summary: "Generated result",
      text: "Already generated",
      files: [{ materialId: output.materialId }],
    });
    expect(pending.receipt.state).toBe("pending-delivery");
    expect(pending.committed).toBe(false);
    yield* files.remove({ projectId: "project", actor: owner, materialId: output.materialId });
    expect((yield* request("project/tasks/task/result/retry", undefined, {})).status).toBe(401);
    expect(
      (yield* request("other-project/tasks/task/result/retry", reviewer.userId, {})).status,
    ).toBe(404);
    expect(
      (yield* request("project/tasks/other-task/result/retry", reviewer.userId, {})).status,
    ).toBe(404);
    failing = false;
    const retried = yield* request("project/tasks/task/result/retry", reviewer.userId, {});
    expect(retried.status, yield* Effect.promise(() => retried.clone().text())).toBe(200);
    expect(yield* Effect.promise(() => retried.json())).toEqual({
      receipt: expect.objectContaining({
        deliveryId: pending.receipt.deliveryId,
        summary: "Generated result",
        text: "Already generated",
        files: pending.receipt.files,
        state: "saved",
        savedAt: expect.any(String),
      }),
      committed: true,
    });
    for (const userId of [reviewer.userId, "deputy"]) {
      const result = yield* request("project/tasks/task/result", userId);
      expect(result.status).toBe(200);
      expect(yield* Effect.promise(() => result.json())).toEqual({
        receipt: expect.objectContaining({
          deliveryId: pending.receipt.deliveryId,
          state: "saved",
          files: pending.receipt.files,
        }),
        taskStatus: "completed",
      });
      expect(
        (yield* request(`project/tasks/task/materials/${output.materialId}/download`, userId))
          .status,
      ).toBe(200);
      expect((yield* request("other-project/tasks/task/result", userId)).status).toBe(404);
    }
    expect((yield* request("project/tasks/task/result/retry", "deputy", {})).status).toBe(200);
    unreadable = true;
    const unavailable = yield* request("project/tasks/task/result", reviewer.userId);
    expect(unavailable.status).toBe(200);
    expect(yield* Effect.promise(() => unavailable.json())).toMatchObject({
      taskStatus: "completed",
      receipt: { state: "saved", deliveryId: pending.receipt.deliveryId },
      readError: expect.any(String),
    });
    unreadable = false;
    const recovered = yield* request("project/tasks/task/result", reviewer.userId);
    expect(yield* Effect.promise(() => recovered.json())).not.toHaveProperty("readError");
    const delivery = yield* Effect.acquireRelease(
      Effect.sync(() => createWorkbenchDeliveryService({ storageRoot: root })),
      (service) => Effect.sync(() => service.close()),
    );
    expect(delivery.getReceipt("task", owner, "project")?.state).toBe("saved");
    expect(delivery.getReceipt("task", reviewer, "project")).toBeUndefined();
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "the task retry endpoint recovers after the first receipt insert fails, preserving output and ownership",
  () =>
    Effect.gen(function* () {
      let materialId = "";
      let attemptId = "attempt";
      const { files, request, stage, root } = yield* setup(undefined, (taskId) =>
        Effect.succeed(
          taskId === "task"
            ? {
                projectId: "project",
                taskId,
                attemptId,
                summary: "Reviewed output",
                text: "Original generated output",
                files: [{ materialId }],
              }
            : undefined,
        ),
      );
      const output = yield* stage("result.txt");
      materialId = output.materialId;
      yield* files.capture({
        projectId: "project",
        taskId: "task",
        actor: owner,
        materialIds: [materialId],
      });
      const database = yield* Effect.acquireRelease(
        Effect.sync(() => new NodeSqlite.DatabaseSync(NodePath.join(root, "files.sqlite"))),
        (connection) => Effect.sync(() => connection.close()),
      );
      database.exec(
        "CREATE TRIGGER fail_receipt BEFORE INSERT ON deliveries BEGIN SELECT RAISE(FAIL, 'receipt storage unavailable'); END",
      );
      const input = {
        projectId: "project",
        taskId: "task",
        attemptId: "attempt",
        actor: owner,
        summary: "Reviewed output",
        text: "Original generated output",
        files: [{ materialId }],
      };
      const failed = yield* files.finalize(input).pipe(Effect.result);
      expect(failed).toMatchObject({ _tag: "Failure", failure: { code: "unavailable" } });
      expect((yield* files.result(input)).receipt).toBeUndefined();
      expect((yield* request("project/tasks/task/result/retry", reviewer.userId, {})).status).toBe(
        503,
      );
      database.exec("DROP TRIGGER fail_receipt");
      attemptId = "stale-attempt";
      expect((yield* request("project/tasks/task/result/retry", reviewer.userId, {})).status).toBe(
        404,
      );
      attemptId = "attempt";
      expect((yield* request("project/tasks/task/result/retry", undefined, {})).status).toBe(401);
      expect(
        (yield* request("other-project/tasks/task/result/retry", reviewer.userId, {})).status,
      ).toBe(404);
      expect(
        (yield* request("project/tasks/other-task/result/retry", reviewer.userId, {})).status,
      ).toBe(404);
      const retried = yield* request("project/tasks/task/result/retry", reviewer.userId, {});
      expect(retried.status).toBe(200);
      expect(yield* Effect.promise(() => retried.json())).toMatchObject({
        committed: true,
        receipt: {
          attemptId: "attempt",
          state: "saved",
          summary: input.summary,
          text: input.text,
          files: [expect.objectContaining({ materialId })],
        },
      });
      expect((yield* request("project/tasks/task/result/retry", "deputy", {})).status).toBe(200);
      expect(database.prepare("SELECT owner_id FROM deliveries").all()).toEqual([
        { owner_id: owner.userId },
      ]);
      expect((yield* files.result(input)).taskStatus).toBe("completed");
    }).pipe(Effect.provide(NodeServices.layer)),
);
