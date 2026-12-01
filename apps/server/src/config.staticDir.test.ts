import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { resolveStaticDir } from "./config.ts";

it.layer(NodeServices.layer)("default static client", (it) => {
  it.effect.each([
    { bundled: true, workbench: true, expected: "client" },
    { bundled: false, workbench: true, expected: "../../workbench-web/dist" },
    { bundled: false, workbench: false, expected: undefined },
  ])("selects $expected and never falls back to the legacy web build", (scenario) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const bundled = path.resolve(import.meta.dirname, "client");
      const workbench = path.resolve(import.meta.dirname, "../../workbench-web/dist");
      const legacy = path.resolve(import.meta.dirname, "../../web/dist");
      const result = yield* resolveStaticDir().pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          exists: (file) =>
            Effect.succeed(
              (scenario.bundled && file === path.join(bundled, "index.html")) ||
                (scenario.workbench && file === path.join(workbench, "index.html")) ||
                file === path.join(legacy, "index.html"),
            ),
        }),
      );
      assert.equal(
        result,
        scenario.expected === undefined
          ? undefined
          : path.resolve(import.meta.dirname, scenario.expected),
      );
    }),
  );
});
