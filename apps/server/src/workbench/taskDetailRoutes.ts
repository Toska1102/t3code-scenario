import * as Layer from "effect/Layer";

import * as TaskDetail from "./TaskDetail.ts";
import * as TaskDetailThreads from "./TaskDetailThreads.ts";
import * as TaskDetailHttp from "./taskDetailHttp.ts";
import * as WorkflowStore from "../workflows/WorkflowStore.ts";

export const layer = TaskDetailHttp.layer.pipe(
  Layer.provide(
    TaskDetail.layer.pipe(
      Layer.provide(TaskDetailThreads.layer),
      Layer.provide(WorkflowStore.layer),
    ),
  ),
);
