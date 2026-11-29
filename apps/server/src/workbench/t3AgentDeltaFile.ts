import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { emptyWorkbenchAgentDeltas, type WorkbenchAgentDeltas } from "./t3AgentInstanceStore.ts";
import * as ServerConfig from "../config.ts";

const DeltaSchema = Schema.Struct({
  defaultInstanceId: Schema.optionalKey(Schema.String),
  models: Schema.Record(
    Schema.String,
    Schema.Record(
      Schema.String,
      Schema.Struct({
        enabled: Schema.optionalKey(Schema.Boolean),
        favorite: Schema.optionalKey(Schema.Boolean),
      }),
    ),
  ),
  customModels: Schema.Record(Schema.String, Schema.mutable(Schema.Array(Schema.String))),
  lastCheck: Schema.Record(
    Schema.String,
    Schema.Struct({
      checkedAt: Schema.String,
      status: Schema.Literals([
        "available",
        "unauthenticated",
        "not_found",
        "timeout",
        "unavailable",
      ]),
      message: Schema.String,
      version: Schema.optionalKey(Schema.String),
      modelsDiscovered: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
    }),
  ),
});

const DeltaJson = Schema.fromJsonString(DeltaSchema);
const decodeDelta = Schema.decodeEffect(DeltaJson);
const encodeDelta = Schema.encodeEffect(DeltaJson);

export class T3AgentDeltaFile extends Context.Service<
  T3AgentDeltaFile,
  {
    readonly read: Effect.Effect<
      WorkbenchAgentDeltas,
      PlatformError.PlatformError | Schema.SchemaError
    >;
    readonly write: (
      deltas: WorkbenchAgentDeltas,
    ) => Effect.Effect<void, PlatformError.PlatformError | Schema.SchemaError>;
  }
>()("t3/workbench/t3AgentDeltaFile") {}

const make = Effect.fn("T3AgentDeltaFile.make")(function* (stateDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const { join } = yield* Path.Path;
  const context = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const writes = yield* Semaphore.make(1);
  const path = join(stateDir, "workbench-agent-deltas.json");
  return T3AgentDeltaFile.of({
    read: fs.readFileString(path).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
      Effect.flatMap((contents) =>
        contents === undefined
          ? Effect.succeed(emptyWorkbenchAgentDeltas())
          : decodeDelta(contents),
      ),
    ),
    write: Effect.fn("T3AgentDeltaFile.write")((deltas) =>
      writes.withPermits(1)(
        Effect.gen(function* () {
          const lastCheck = Object.fromEntries(
            Object.entries(deltas.lastCheck).map(
              ([id, { version, modelsDiscovered, ...check }]) => [
                id,
                {
                  ...check,
                  ...(version !== undefined && { version }),
                  ...(modelsDiscovered !== undefined && { modelsDiscovered }),
                },
              ],
            ),
          );
          const contents = yield* encodeDelta({ ...deltas, lastCheck });
          yield* fs.chmod(path, 0o600).pipe(
            Effect.catchIf(
              (error) => error.reason._tag === "NotFound",
              () => Effect.void,
            ),
          );
          yield* writeFileStringAtomically({ filePath: path, contents }).pipe(
            Effect.provideContext(context),
          );
        }),
      ),
    ),
  });
});

export const layer = (stateDir: string) => Layer.effect(T3AgentDeltaFile, make(stateDir));

export const layerConfig = Layer.unwrap(
  Effect.map(ServerConfig.ServerConfig, (config) => layer(config.stateDir)),
);
