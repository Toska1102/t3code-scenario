import * as Layer from "effect/Layer";

import * as TaskDetail from "./TaskDetail.ts";
import * as TaskDetailThreads from "./TaskDetailThreads.ts";
import * as TaskDetailHttp from "./taskDetailHttp.ts";
import * as WorkflowStore from "../workflows/WorkflowStore.ts";
import * as GoalStepDetails from "./GoalStepDetails.ts";
import * as GoalStepRoutes from "./goalStepRoutes.ts";
import { layerDatabase } from "./WorkbenchGoalStore.ts";

export const layer = Layer.mergeAll(TaskDetailHttp.layer, GoalStepRoutes.layer.pipe(
  Layer.provide(GoalStepDetails.layer.pipe(Layer.provide(layerDatabase))),
)).pipe(
  Layer.provide(
    TaskDetail.layer.pipe(
      Layer.provide(TaskDetailThreads.layer),
      Layer.provide(WorkflowStore.layer),
    ),
  ),
  Layer.provide(TaskDetailThreads.layer),
);
