import * as WorkbenchAdapters from "@t3tools/workbench-adapters";
import { Projects, Teams } from "@t3tools/workbench-core";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";

import * as ServerHttp from "../http.ts";
import * as auth from "./auth.ts";
import * as DeletionRoutes from "./deletionRoutes.ts";

const { SqliteWorkbenchStore, WorkbenchHttp } = WorkbenchAdapters;

/** The workbench inside the T3 server: SQLite storage, use cases, and HTTP routes. */
export const layer = Layer.mergeAll(
  WorkbenchHttp.layer.pipe(Layer.provide(auth.layerAuthenticatedAdmin)),
  WorkbenchHttp.activityLayer.pipe(Layer.provide(auth.layerAuthenticatedTaskReader)),
  DeletionRoutes.layer,
).pipe(
  HttpRouter.provideRequest(
    Layer.mergeAll(Teams.layer, Projects.layer).pipe(Layer.provide(SqliteWorkbenchStore.layer)),
  ),
  Layer.provide(ServerHttp.layerApiBodyLimit),
);
