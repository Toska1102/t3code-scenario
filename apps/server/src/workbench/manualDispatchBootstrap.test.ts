import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { createWorkbenchReviewMemoryStore } from "../../../../packages/workbench-core/src/tasks/workbenchReviewMemoryStore.ts";
import { createWorkbenchReviewService } from "../../../../packages/workbench-core/src/tasks/workbenchReviewService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Workflows from "../workflows/Workflows.ts";
import { WorkbenchDispatch } from "./WorkbenchDispatch.ts";
import { WorkbenchRuntimeReviews } from "./WorkbenchRuntimeReviews.ts";
import { createWorkbenchReviewService } from "../../../../packages/workbench-core/src/tasks/workbenchReviewService.ts";
import { createWorkbenchReviewMemoryStore } from "../../../../packages/workbench-core/src/tasks/workbenchReviewMemoryStore.ts";
import { layerRecovery } from "./manualDispatchBootstrap.ts";

it.effect("review notification recovery runs even when dispatch recovery is unavailable", () =>
  Effect.gen(function* () {
    let awakened = 0;
    yield* Layer.build(
      layerRecovery.pipe(
        Layer.provide(
          Layer.mock(WorkbenchDispatch)({
            recover: () =>
              Effect.fail(new Workflows.WorkflowInputError({ problem: "Run unavailable" })),
          }),
        ),
        Layer.provide(
          Layer.mock(ServerSettings.ServerSettingsService)({
            subscribeChanges: Effect.succeed(Stream.empty),
          }),
        ),
        Layer.provide(
          Layer.mock(WorkbenchRuntimeReviews)({
            service: createWorkbenchReviewService({ store: createWorkbenchReviewMemoryStore() }),
            wakePending: () =>
              Effect.sync(() => {
                awakened++;
              }),
          }),
        ),
        Layer.provide(Layer.succeed(Workflows.Workflows, Workflows.off)),
      ),
    );
    assert.equal(awakened, 1);
  }).pipe(Effect.scoped),
);
