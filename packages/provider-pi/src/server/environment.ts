import type { ProviderInstanceEnvironment } from "@t3tools/contracts";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import type { PiSettings } from "../settings.ts";

export const makePiEnvironment = Effect.fn("makePiEnvironment")(function* (
  config: Pick<PiSettings, "homePath"> | undefined,
  environment?: ProviderInstanceEnvironment,
  baseEnv?: NodeJS.ProcessEnv,
) {
  const merged = yield* mergeProviderInstanceEnvironment(environment, baseEnv);
  const directory = config?.homePath.trim();
  if (!directory) return merged;
  const home = yield* HostProcess.HomeDirectory;
  return { ...merged, PI_CODING_AGENT_DIR: expandHomePath(directory, home) };
});
