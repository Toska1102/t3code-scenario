import { syncWriteDirectory, writeFileAtomically } from "@t3tools/shared/atomicWrite";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ServerConfig from "./config.ts";

const JournalJson = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.String.check(Schema.isUUID(4)),
    previousSecrets: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        value: Schema.NullOr(Schema.Uint8ArrayFromBase64),
      }),
    ),
    workbenchDeltas: Schema.optionalKey(Schema.String),
  }),
);
export type SettingsWriteJournal = typeof JournalJson.Type;

class InvalidSettingsJournal extends Schema.TaggedError<InvalidSettingsJournal>()(
  "InvalidSettingsJournal",
  {},
) {}

const decodeJournal = Schema.decodeEffect(JournalJson);
const encodeJournal = Schema.encodeEffect(JournalJson);

export const workbenchAgentDeltaFileName = "workbench-agent-deltas.json";

export const writeWorkbenchAgentDeltas = (stateDir: string, contents: string) =>
  Effect.flatMap(Path.Path, (path) =>
    writeFileAtomically({
      filePath: path.join(stateDir, workbenchAgentDeltaFileName),
      contents,
      mode: 0o600,
    }),
  );

export const settingsWriteIdKey = "_t3SettingsWriteId";

export const make = Effect.gen(function* () {
  const { secretsDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const filePath = path.join(secretsDir, "settings-write-journal.json");
  const context = yield* Effect.context<FileSystem.FileSystem | Path.Path>();

  return {
    read: fs.readFileString(filePath).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
      Effect.flatMap((contents) =>
        contents === undefined
          ? Effect.undefined
          : decodeJournal(contents).pipe(Effect.mapError(() => new InvalidSettingsJournal())),
      ),
    ),
    write: Effect.fn("SettingsWriteJournal.write")(function* (journal: SettingsWriteJournal) {
      const contents = yield* encodeJournal(journal);
      yield* writeFileAtomically({ filePath, contents, mode: 0o600, followSymlinks: false }).pipe(
        Effect.provideContext(context),
      );
    }),
    clear: fs
      .remove(filePath, { force: true })
      .pipe(Effect.andThen(syncWriteDirectory(secretsDir).pipe(Effect.provideContext(context)))),
  };
});
