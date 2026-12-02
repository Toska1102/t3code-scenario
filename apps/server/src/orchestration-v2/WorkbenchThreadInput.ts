import {
  type OrchestrationV2ThreadShell,
  WORKBENCH_EXECUTOR_NAME,
  GOAL_EXECUTOR_NAME,
  MANUAL_ROOT_CONVERSATION_ORIGIN,
  ROLE_MEMORY_ORIGIN,
} from "@t3tools/contracts";

export const isManualRootThread = (
  thread: Pick<OrchestrationV2ThreadShell, "workflowRun"> | null,
) => thread?.workflowRun?.workflow === MANUAL_ROOT_CONVERSATION_ORIGIN;

export const isWorkbenchThread = (thread: Pick<OrchestrationV2ThreadShell, "workflowRun"> | null) =>
  isManualRootThread(thread) ||
  thread?.workflowRun?.workflow === WORKBENCH_EXECUTOR_NAME ||
  thread?.workflowRun?.workflow === GOAL_EXECUTOR_NAME ||
  thread?.workflowRun?.workflow === ROLE_MEMORY_ORIGIN ||
  thread?.workflowRun?.workflow === "workbench-goal";

export const refusalMessage =
  "Internal workbench threads cannot take native messages or continuations. Use the workbench's root conversation instead.";
