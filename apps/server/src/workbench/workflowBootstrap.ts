import * as NodeSqlite from "node:sqlite";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { createAssistantGenerator } from "../../../../packages/workbench-core/src/workflow/assistantGenerator.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";
import { createT3WorkflowDraftGenerator } from "./T3WorkflowDraftGenerator.ts";
import { WorkflowDatabase, layer as serviceLayer } from "./WorkbenchWorkflows.ts";
import * as WorkflowHttp from "./workflowHttp.ts";
import * as ServerHttp from "../http.ts";

export const layerDatabase = Layer.effect(
  WorkflowDatabase,
  Effect.gen(function* () {
    yield* SqlClient.SqlClient;
    const config = yield* ServerConfig.ServerConfig;
    const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
    const settings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
    const generators = yield* Effect.serviceOption(TextGenerators.TextGenerators);
    const db = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const database = new NodeSqlite.DatabaseSync(config.dbPath);
        database.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000");
        return database;
      }),
      (database) => Effect.sync(() => database.close()),
    );
    return WorkflowDatabase.of({
      db,
      generatorForProject: async (project) => {
        if (Option.isSome(settings) && Option.isSome(generators)) {
          const selection = (await runPromise(settings.value.getSettings))
            .textGenerationModelSelection;
          const runner = await runPromise(generators.value.runner(selection.instanceId));
          if (runner)
            return createT3WorkflowDraftGenerator({
              runner,
              modelSelection: selection,
              project,
              cwd: project.workDirectory ?? config.cwd,
            });
        }
        return createAssistantGenerator();
      },
    });
  }),
);

export const layer = WorkflowHttp.layer.pipe(
  Layer.provide(serviceLayer.pipe(Layer.provide(layerDatabase))),
  Layer.provide(ServerHttp.layerApiBodyLimit),
);
