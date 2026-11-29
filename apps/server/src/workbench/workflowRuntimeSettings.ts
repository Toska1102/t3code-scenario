import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { ServerSettingsService } from "../serverSettings.ts";
import { layerAuthenticatedAdmin, layerAuthenticatedExecutionAdmin } from "./auth.ts";

const path = "/api/workbench/workflow-runtime";
const read = Effect.gen(function* () {
  const settings = yield* ServerSettingsService;
  const { workflowsEnabled } = yield* settings.getSettings;
  return HttpServerResponse.jsonUnsafe({ workflowsEnabled });
}).pipe(
  Effect.orElseSucceed(() =>
    HttpServerResponse.jsonUnsafe(
      { error: { message: "无法读取工作流设置，请重试。" } },
      { status: 503 },
    ),
  ),
);
const enable = Effect.gen(function* () {
  const settings = yield* ServerSettingsService;
  const { workflowsEnabled } = yield* settings.updateSettings({ workflowsEnabled: true });
  return HttpServerResponse.jsonUnsafe({ workflowsEnabled });
}).pipe(
  Effect.orElseSucceed(() =>
    HttpServerResponse.jsonUnsafe(
      { error: { message: "无法保存工作流设置，请重试。" } },
      { status: 503 },
    ),
  ),
);

export const layer = Layer.mergeAll(
  HttpRouter.add("GET", path, read).pipe(Layer.provide(layerAuthenticatedAdmin)),
  HttpRouter.add("POST", `${path}/enable`, enable).pipe(
    Layer.provide(layerAuthenticatedExecutionAdmin),
  ),
);
