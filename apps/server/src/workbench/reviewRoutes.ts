import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { layerKeyValues } from "../workflows/stepServices.ts";
import * as DispatchStore from "./WorkbenchDispatchStore.ts";
import * as RuntimeReviews from "./WorkbenchRuntimeReviews.ts";
import { createWorkbenchReviewHttpLayer } from "./workbenchReviewHttp.ts";

export const layer = Layer.unwrap(
  RuntimeReviews.reviewOperations.pipe(Effect.map(createWorkbenchReviewHttpLayer)),
).pipe(Layer.provide(DispatchStore.layer), Layer.provide(layerKeyValues));
