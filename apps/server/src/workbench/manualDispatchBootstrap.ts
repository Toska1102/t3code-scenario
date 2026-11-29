import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as ServerSettings from "../serverSettings.ts";
import { layerKeyValues } from "../workflows/stepServices.ts";
import * as ManualDispatch from "./ManualDispatch.ts";
import * as Dispatch from "./WorkbenchDispatch.ts";
import * as Store from "./WorkbenchDispatchStore.ts";
import * as WorkflowBootstrap from "./workflowBootstrap.ts";
import * as Files from "./files/bootstrap.ts";
import * as AgentDeltas from "./t3AgentDeltaFile.ts";
import { WorkbenchRuntimeReviews } from "./WorkbenchRuntimeReviews.ts";
import { Workflows } from "../workflows/Workflows.ts";

const layerDispatch = Dispatch.layer.pipe(
  Layer.provide(Dispatch.layerCapabilitiesUnknown),
  Layer.provide(Files.layerService),
  Layer.provide(Store.layer),
  Layer.provide(layerKeyValues),
);

export const layerRecovery = Layer.effectDiscard(
  Effect.gen(function* () {
    const dispatch = yield* Dispatch.WorkbenchDispatch;
    const settings = yield* ServerSettings.ServerSettingsService;
    const reviews = yield* WorkbenchRuntimeReviews;
    const workflows = yield* Workflows;
    const recover = dispatch.recover().pipe(
      Effect.catch((error) => Effect.logWarning("Manual dispatch recovery remains pending", error)),
      Effect.andThen(reviews.wakePending(workflows)),
    );
    yield* recover;
    yield* (yield* settings.subscribeChanges).pipe(
      Stream.filter((current) => current.workflowsEnabled),
      Stream.runForEach(() => recover),
      Effect.forkScoped,
    );
  }),
);

export const layer = Layer.mergeAll(ManualDispatch.layer, layerRecovery).pipe(
  Layer.provideMerge(layerDispatch),
  Layer.provide(Files.layerService),
  Layer.provide(Store.layer),
  Layer.provide(layerKeyValues),
  Layer.provide(WorkflowBootstrap.layerDatabase),
  Layer.provide(AgentDeltas.layerConfig),
);
