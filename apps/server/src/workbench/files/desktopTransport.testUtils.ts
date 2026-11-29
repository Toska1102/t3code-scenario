import * as NodeSqlite from "node:sqlite";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthSessionId, AuthStandardClientScopes } from "@t3tools/contracts";
import { ProjectRepository } from "@t3tools/workbench-core";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerHttp from "../../http.ts";
import * as WorkbenchFiles from "./WorkbenchFiles.ts";
import * as FilesHttp from "./http.ts";
import * as WorkbenchWorkflows from "../WorkbenchWorkflows.ts";
import * as WorkflowHttp from "../workflowHttp.ts";

export function createDesktopFilesTestHandler() {
  const files = Layer.unwrap(
    Effect.gen(function* () {
      const filesystem = yield* FileSystem.FileSystem;
      const storageRoot = yield* filesystem.makeTempDirectoryScoped({
        prefix: "wb-desktop-materials-",
      });
      return FilesHttp.layer.pipe(Layer.provide(WorkbenchFiles.layerAt({ storageRoot })));
    }),
  ).pipe(
    Layer.provide(
      Layer.mock(ProjectRepository.ProjectRepository)({
        findById: () => Effect.succeed({ id: "project" } as never),
      }),
    ),
    Layer.provide(Layer.mock(WorkbenchFiles.WorkbenchFileTasks)({})),
  );
  const database = Layer.effect(
    WorkbenchWorkflows.WorkflowDatabase,
    Effect.acquireRelease(
      Effect.sync(() => {
        const db = new NodeSqlite.DatabaseSync(":memory:");
        db.exec(`CREATE TABLE workbench_projects (id TEXT PRIMARY KEY, name TEXT, team_id TEXT, work_directory TEXT);
        INSERT INTO workbench_projects VALUES ('project', 'Project', NULL, NULL);`);
        return { db };
      }),
      ({ db }) => Effect.sync(() => db.close()),
    ),
  );
  return HttpRouter.toWebHandler(
    Layer.mergeAll(
      files,
      WorkflowHttp.layer.pipe(
        Layer.provide(WorkbenchWorkflows.layer.pipe(Layer.provide(database))),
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
      Layer.provide(
        ServerConfig.layerTest(import.meta.dirname, { prefix: "desktop-materials-cors-" }),
      ),
      Layer.provide(NodeServices.layer),
      Layer.provide(NodeCrypto.layer),
    ),
    { disableLogger: true },
  );
}
