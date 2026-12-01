import { isOfficialPiAgentTrailExtension } from "./agentTrailIdentity.ts";
import type { ServerProvider } from "@t3tools/contracts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { PI_ARGUMENTS_WITH_VALUES } from "./mcpInjection.ts";

export const checkPiAgentTrail = Effect.fn("PiProviderStatus.checkPiAgentTrail")(function* (
  environment: NodeJS.ProcessEnv,
  launchArgs: readonly string[],
  cwd?: string,
): Effect.fn.Return<ServerProvider["piAgentTrail"], never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  let agentDir = environment.PI_CODING_AGENT_DIR?.trim() || path.join(home, ".pi", "agent");
  const explicitExtensions: string[] = [];
  let autoDiscovery = true;
  for (let index = 0; index < launchArgs.length; index++) {
    const arg = launchArgs[index]!;
    if (arg === "--no-extensions" || arg === "-ne") autoDiscovery = false;
    if (arg.startsWith("--agent-dir=")) agentDir = arg.slice("--agent-dir=".length);
    if (arg !== "--agent-dir" && !PI_ARGUMENTS_WITH_VALUES.has(arg)) continue;
    const value = launchArgs[++index];
    if (!value) continue;
    if (arg === "--agent-dir") agentDir = value;
    if (arg === "--extension" || arg === "-e") explicitExtensions.push(value);
  }

  const verifiedFile = (file: string) =>
    fs.stat(file).pipe(
      Effect.flatMap((info) =>
        info.type === "File" && info.size <= 16_384n
          ? fs.open(file).pipe(Effect.flatMap((handle) => handle.readAlloc(16_385)))
          : Effect.succeed(Option.none<Uint8Array>()),
      ),
      Effect.scoped,
      Effect.map(
        (bytes) =>
          Option.isSome(bytes) &&
          bytes.value.length <= 16_384 &&
          isOfficialPiAgentTrailExtension(bytes.value),
      ),
      Effect.orElseSucceed(() => false),
    );
  const resolve = (file: string) => path.resolve(cwd ?? ".", expandHomePath(file, home));
  const directory = resolve(agentDir);
  const files = explicitExtensions
    .filter((file) => /(?:^|[/\\])(?:agenttrail\.[jt]s|agenttrail-pi[/\\]index\.js)$/u.test(file))
    .map(resolve);
  if (autoDiscovery) {
    files.push(
      path.join(directory, "extensions", "agenttrail.js"),
      path.join(directory, "npm", "node_modules", "agenttrail-pi", "index.js"),
    );
  }
  for (const file of files) {
    if (yield* verifiedFile(file)) return "verified";
  }
  return autoDiscovery || explicitExtensions.length > 0 ? "not_verified" : "extensions_disabled";
});
