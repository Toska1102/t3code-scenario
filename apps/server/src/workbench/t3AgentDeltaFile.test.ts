import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as T3AgentDeltaFile from "./t3AgentDeltaFile.ts";
import { emptyWorkbenchAgentDeltas } from "./t3AgentInstanceStore.ts";

const withFixture = <Result, Error>(
  use: (fixture: {
    port: T3AgentDeltaFile.T3AgentDeltaFile["Service"];
    directory: string;
    fs: FileSystem.FileSystem;
    path: Path.Path;
    platform: NodeJS.Platform;
  }) => Effect.Effect<Result, Error>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const platform = yield* HostProcess.Platform;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agent-deltas-" });
      const port = yield* T3AgentDeltaFile.T3AgentDeltaFile.pipe(
        Effect.provide(T3AgentDeltaFile.layer(directory)),
      );
      return yield* use({ port, directory, fs, path, platform });
    }),
  ).pipe(Effect.provide(NodeServices.layer));

describe("T3 agent delta persistence", () => {
  it.effect("persists unsuccessful checks without discovered models", () =>
    withFixture(({ port }) =>
      Effect.gen(function* () {
        const lastCheck = {
          checkedAt: "2026-11-29T00:00:00.000Z",
          status: "unauthenticated" as const,
          message: "Needs login",
        };
        Object.defineProperty(lastCheck, "modelsDiscovered", {
          value: undefined,
          enumerable: true,
        });
        yield* port.write({ ...emptyWorkbenchAgentDeltas(), lastCheck: { codex: lastCheck } });
        expect((yield* port.read).lastCheck.codex).toMatchObject({ status: "unauthenticated" });
      }),
    ),
  );

  it.effect("creates private atomic snapshots that survive concurrent readers and writes", () =>
    withFixture(({ port, directory, fs, path, platform }) =>
      Effect.gen(function* () {
        const file = path.join(directory, "workbench-agent-deltas.json");
        expect(yield* port.read).toEqual(emptyWorkbenchAgentDeltas());
        yield* port.write({ ...emptyWorkbenchAgentDeltas(), defaultInstanceId: "codex" });
        yield* fs.chmod(file, 0o644);
        yield* Effect.all(
          Array.from({ length: 20 }, (_, index) =>
            Effect.gen(function* () {
              yield* port.write({
                ...emptyWorkbenchAgentDeltas(),
                defaultInstanceId: `codex-${index}`,
              });
              expect((yield* port.read).defaultInstanceId).toMatch(/^codex-/);
            }),
          ),
          { concurrency: "unbounded" },
        );
        if (platform !== "win32") expect((yield* fs.stat(file)).mode & 0o777).toBe(0o600);
        expect(yield* fs.readDirectory(directory)).toEqual(["workbench-agent-deltas.json"]);
      }),
    ),
  );

  it.effect("does not silently reset corrupt or invalid persisted data", () =>
    withFixture(({ port, directory, fs, path }) =>
      Effect.gen(function* () {
        const file = path.join(directory, "workbench-agent-deltas.json");
        for (const contents of [
          "{",
          '{"models": null}',
          '{"models": {}, "customModels": [], "lastCheck": {}}',
        ]) {
          yield* fs.writeFileString(file, contents);
          expect((yield* Effect.exit(port.read))._tag).toBe("Failure");
          expect(yield* fs.readFileString(file)).toBe(contents);
        }
      }),
    ),
  );
});
