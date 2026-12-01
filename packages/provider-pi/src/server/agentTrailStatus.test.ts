import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { checkPiAgentTrail } from "./agentTrailStatus.ts";

it.effect(
  "does not verify a similarly named Pi extension and respects explicit extension flags",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "pi-agenttrail-fixture-" });
      const agentDir = path.join(home, "profile");
      const extensions = path.join(agentDir, "extensions");
      yield* fs.makeDirectory(extensions, { recursive: true });
      const imitation = path.join(extensions, "agenttrail.js");
      yield* fs.writeFileString(imitation, "export default function agenttrail() {}\n");
      const env = { PI_CODING_AGENT_DIR: agentDir };

      expect(yield* checkPiAgentTrail(env, [])).toBe("not_verified");
      expect(yield* checkPiAgentTrail(env, ["--no-extensions"])).toBe("extensions_disabled");
      expect(yield* checkPiAgentTrail(env, ["--no-extensions", "-e", imitation])).toBe(
        "not_verified",
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
