import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthSessionId, AuthStandardClientScopes } from "@t3tools/contracts";
import { ProjectRepository } from "@t3tools/workbench-core";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";
import { expect, it, vi } from "vite-plus/test";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerHttp from "../../http.ts";
import * as WorkbenchFiles from "./WorkbenchFiles.ts";
import * as FilesHttp from "./http.ts";
import * as WorkbenchWorkflows from "../WorkbenchWorkflows.ts";
import * as WorkflowHttp from "../workflowHttp.ts";
import { createWorkbenchFilesClient } from "../../../../workbench-web/src/files/filesClient.ts";
import { createWorkflowHttpClient } from "../../../../workbench-web/src/workflows/workflowHttpClient.ts";
import { workbenchFetch } from "../../../../workbench-web/src/http.ts";

it("creates an attached workflow through the desktop transport and permits replacing and removing its material", async () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "wb-desktop-materials-"));
  const db = new NodeSqlite.DatabaseSync(":memory:");
  db.exec(`CREATE TABLE workbench_projects (id TEXT PRIMARY KEY, name TEXT, team_id TEXT, work_directory TEXT);
    INSERT INTO workbench_projects VALUES ('project', 'Project', NULL, NULL);`);
  const routes = Layer.mergeAll(
    FilesHttp.layer.pipe(
      Layer.provide(WorkbenchFiles.layerAt({ storageRoot: root })),
      Layer.provide(
        Layer.mock(ProjectRepository.ProjectRepository)({
          findById: () => Effect.succeed({ id: "project" } as never),
        }),
      ),
      Layer.provide(Layer.mock(WorkbenchFiles.WorkbenchFileTasks)({})),
    ),
    WorkflowHttp.layer.pipe(
      Layer.provide(
        WorkbenchWorkflows.layer.pipe(
          Layer.provide(Layer.succeed(WorkbenchWorkflows.WorkflowDatabase, { db })),
        ),
      ),
    ),
    ServerHttp.layerBrowserApiCors,
  ).pipe(
    Layer.provide(
      Layer.mock(EnvironmentAuth.EnvironmentAuth)({
        authenticateHttpRequest: (request) =>
          request.headers.authorization === "Bearer desktop-session"
            ? Effect.succeed({
                sessionId: AuthSessionId.make("desktop"),
                subject: "desktop-bootstrap",
                method: "bearer-access-token" as const,
                scopes: AuthStandardClientScopes,
              })
            : Effect.fail(
                new EnvironmentAuth.ServerAuthSessionCredentialValidationError({
                  cause: new Error("unauthenticated"),
                }),
              ),
      }),
    ),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "desktop-materials-cors-" })),
    Layer.provide(NodeServices.layer),
    Layer.provide(NodeCrypto.layer),
  );
  const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
  const origin = "t3code://app";
  vi.stubGlobal("window", {
    location: { origin },
    desktopBridge: {
      getLocalEnvironmentBootstraps: () => [{ id: "primary", httpBaseUrl: "http://backend.test/" }],
      getLocalEnvironmentBearerToken: async () => "desktop-session",
    },
  });
  vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const request = new Request(input, init);
    const requestedHeaders = [...request.headers.keys()];
    const preflight = await handler(
      new Request(request.url, {
        method: "OPTIONS",
        headers: {
          origin,
          "access-control-request-method": request.method,
          "access-control-request-headers": requestedHeaders.join(", "),
        },
      }),
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
    expect(
      preflight.headers
        .get("access-control-allow-methods")
        ?.split(",")
        .map((method) => method.trim()),
    ).toContain(request.method);
    const allowed =
      preflight.headers
        .get("access-control-allow-headers")
        ?.split(",")
        .map((header) => header.trim().toLowerCase()) ?? [];
    for (const header of requestedHeaders) expect(allowed).toContain(header);
    request.headers.set("origin", origin);
    return handler(request);
  });
  try {
    const files = createWorkbenchFilesClient("project");
    const file = new File(["attached notes"], "notes.txt", { type: "text/plain" });
    const upload = {
      localId: "desktop-workflow-0",
      file,
      name: file.name,
      status: "ready" as const,
    };
    const material = await files.upload(upload);
    const client = createWorkflowHttpClient("project", {
      fetch: workbenchFetch,
      submissionKey: "desktop-workflow",
    });
    const input = {
      description: "Review the attached notes",
      materials: [{ id: material.materialId, fileName: material.name }],
    };
    const workflow = await client.createWorkflowDraft(input);
    expect(workflow.ok).toBe(true);
    if (!workflow.ok) throw new Error("Workflow creation failed");
    const materials = await files.list();
    expect(materials).toHaveLength(1);
    expect((await client.loadEditor(workflow.value.id)).draft.materials).toEqual([
      { id: materials[0]!.materialId, fileName: "notes.txt" },
    ]);
    expect(await files.upload(upload)).toEqual(material);
    expect(await client.createWorkflowDraft(input)).toEqual(workflow);
    expect(await files.list()).toHaveLength(1);
    const replacement = await files.upload({
      localId: "replacement",
      name: "replacement.txt",
      status: "ready",
      file: new File(["replacement notes"], "replacement.txt", { type: "text/plain" }),
      previousMaterialId: materials[0]!.materialId,
    });
    expect((await files.list()).map((material) => material.materialId)).toEqual([
      replacement.materialId,
    ]);
    await files.remove(replacement.materialId);
    expect(await files.list()).toEqual([]);
  } finally {
    vi.unstubAllGlobals();
    await dispose();
    db.close();
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});
