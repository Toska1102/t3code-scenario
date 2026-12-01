// @effect-diagnostics nodeBuiltinImport:off -- Copy the offline data tree without following symlinks.
import * as NodeFSP from "node:fs/promises";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ServerConfig from "../config.ts";
import * as ServerOwnership from "../serverOwnership.ts";

class BackupDestinationError extends Schema.TaggedError<BackupDestinationError>()(
  "BackupDestinationError",
  { destination: Schema.String, reason: Schema.Literals(["exists", "overlap"]) },
) {
  override get message() {
    return this.reason === "exists"
      ? `Backup destination ${this.destination} already exists. Choose a new directory.`
      : "Choose a backup destination outside userdata.";
  }
}

class BackupCopyError extends Schema.TaggedError<BackupCopyError>()("BackupCopyError", {
  cause: Schema.Defect(),
}) {
  override get message() {
    return "Could not copy Workbench data. Check disk space, permissions and symlinks in userdata.";
  }
}

export const backup = Effect.fn("WorkbenchData.backup")(function* (
  baseDir: string,
  destination: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const source = yield* fs.realPath(baseDir);
  const { dbPath, stateDir, serverRuntimeStatePath } = yield* ServerConfig.deriveServerPaths(
    source,
    undefined,
  );
  const data = yield* fs.realPath(stateDir);
  const parent = yield* fs.realPath(path.dirname(destination));
  const target = path.join(parent, path.basename(destination));
  const relative = path.relative(data, target);
  if (relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`))) {
    return yield* new BackupDestinationError({ destination, reason: "overlap" });
  }
  if (yield* fs.exists(target)) {
    return yield* new BackupDestinationError({ destination, reason: "exists" });
  }

  yield* ServerOwnership.acquireServerOwnership(serverRuntimeStatePath);
  const stage = yield* fs.makeTempDirectoryScoped({
    directory: parent,
    prefix: ".workbench-backup-",
  });
  const excluded = new Set([
    path.join(data, "server-owner.sqlite"),
    path.join(data, path.basename(serverRuntimeStatePath)),
    path.join(data, `${path.basename(dbPath)}-shm`),
    path.join(data, "state.sqlite-shm"),
    path.join(data, "workbench", "files", "files.sqlite-shm"),
  ]);
  // A stopped writer leaves a stable database and WAL that must be copied together.
  yield* Effect.tryPromise({
    try: () =>
      NodeFSP.cp(data, path.join(stage, "userdata"), {
        recursive: true,
        filter: async (entry) => {
          if (excluded.has(entry)) return false;
          const stat = await NodeFSP.lstat(entry);
          if (!stat.isDirectory() && !stat.isFile()) {
            throw new Error(`Unsupported backup entry: ${path.relative(data, entry)}`);
          }
          return true;
        },
      }),
    catch: (cause) => new BackupCopyError({ cause }),
  }).pipe(Effect.uninterruptible);
  yield* fs.rename(stage, target);
}, Effect.scoped);
