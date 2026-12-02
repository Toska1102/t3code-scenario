import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";

export const LocalWorkbenchUser = Context.Reference<string | undefined>(
  "t3/workbench/LocalWorkbenchUser",
  { defaultValue: () => undefined },
);

export const layer = Layer.effect(
  LocalWorkbenchUser,
  Effect.gen(function* () {
    const identity = yield* ServerEnvironment.ServerEnvironmentIdentity;
    return `workbench-local:${yield* identity.getEnvironmentId}`;
  }),
).pipe(Layer.provide(ServerEnvironment.layerIdentity));
