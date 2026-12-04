import * as Layer from "effect/Layer";

import * as TaskDetail from "./TaskDetail.ts";
import * as TaskDetailThreads from "./TaskDetailThreads.ts";
import * as TaskDetailHttp from "./taskDetailHttp.ts";
import * as WorkflowStore from "../workflows/WorkflowStore.ts";
import { layerKeyValues } from "../workflows/stepServices.ts";
import * as DispatchStore from "./WorkbenchDispatchStore.ts";
import * as GoalStepDetails from "./GoalStepDetails.ts";
import * as GoalStepRoutes from "./goalStepRoutes.ts";
import { layerDatabase } from "./workbenchGoalLayers.ts";
import * as GoalProject from "./goalProjectLocation.ts";
import * as ManualRootRoutes from "./manualRootRoutes.ts";
import * as AgentTrail from "./AgentTrailService.ts";

export const layer = Layer.mergeAll(
  TaskDetailHttp.layer,
  ManualRootRoutes.layer,
  GoalStepRoutes.layer.pipe(
    Layer.provide(
      GoalStepDetails.layer.pipe(Layer.provide(layerDatabase), Layer.provide(GoalProject.layer)),
    ),
  ),
).pipe(
  Layer.provide(TaskDetail.layer.pipe(Layer.provide(WorkflowStore.layer))),
  Layer.provide(DispatchStore.layer),
  Layer.provide(layerKeyValues),
  Layer.provide(TaskDetailThreads.layer.pipe(Layer.provide(AgentTrail.layer))),
);
