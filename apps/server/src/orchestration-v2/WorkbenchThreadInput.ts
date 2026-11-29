import {
  type OrchestrationV2ThreadShell,
  WORKBENCH_EXECUTOR_NAME,
  GOAL_EXECUTOR_NAME,
} from "@t3tools/contracts";

export const isWorkbenchThread = (thread: Pick<OrchestrationV2ThreadShell, "workflowRun"> | null) =>
  thread?.workflowRun?.workflow === WORKBENCH_EXECUTOR_NAME ||
  thread?.workflowRun?.workflow === GOAL_EXECUTOR_NAME ||
  thread?.workflowRun?.workflow === "workbench-goal";

export const refusalMessage =
  "Internal workbench threads cannot take native messages or continuations. Use the workbench's public goal endpoint instead.";
