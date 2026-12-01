import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { bundleClient } from "./cli.ts";

it.layer(NodeServices.layer)("CLI client packaging", (it) => {
  it.effect("packages only the workbench build and removes stale legacy assets", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const repo = yield* fs.makeTempDirectoryScoped({ prefix: "t3-client-package-" });
      const server = path.join(repo, "apps/server");
      const source = path.join(repo, "apps/workbench-web/dist");
      const target = path.join(server, "dist/client");
      yield* fs.makeDirectory(source, { recursive: true });
      yield* fs.makeDirectory(target, { recursive: true });
      yield* fs.writeFileString(path.join(source, "index.html"), "<title>Agent 团队工作台</title>");
      yield* fs.writeFileString(path.join(target, "legacy.js"), "legacy");
      yield* bundleClient(repo, server);
      assert.equal(
        yield* fs.readFileString(path.join(target, "index.html")),
        "<title>Agent 团队工作台</title>",
      );
      assert.isFalse(yield* fs.exists(path.join(target, "legacy.js")));
    }),
  );

  it.effect("fails closed when only the legacy build is available", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const repo = yield* fs.makeTempDirectoryScoped({ prefix: "t3-client-missing-" });
      const legacy = path.join(repo, "apps/web/dist");
      yield* fs.makeDirectory(legacy, { recursive: true });
      yield* fs.writeFileString(path.join(legacy, "index.html"), "legacy");
      const error = yield* bundleClient(repo, path.join(repo, "apps/server")).pipe(Effect.flip);
      assert.equal(error._tag, "ServerCliBuildAssetMissingError");
    }),
  );
});
