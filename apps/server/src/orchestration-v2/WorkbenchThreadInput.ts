import {
  type CommandId,
  type OrchestrationV2Command,
  type OrchestrationV2ThreadShell,
  type ThreadId,
  WORKBENCH_EXECUTOR_NAME,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as Orchestrator from "./Orchestrator.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

export const isWorkbenchThread = (thread: Pick<OrchestrationV2ThreadShell, "workflowRun"> | null) =>
  thread?.workflowRun?.workflow === WORKBENCH_EXECUTOR_NAME ||
  thread?.workflowRun?.workflow === "workbench-goal";

export const refusalMessage =
  "Internal workbench threads cannot take native messages or continuations. Use the workbench's public goal endpoint instead.";

export const assertThreadAllowed = Effect.fn("WorkbenchThreadInput.assertThreadAllowed")(
  function* (command: {
    readonly type: string;
    readonly commandId: CommandId;
    readonly threadId: ThreadId;
  }) {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const thread = yield* threads.getThreadShell(command.threadId);
    if (isWorkbenchThread(thread)) {
      return yield* new Orchestrator.OrchestratorCommandRejectedError({
        commandId: command.commandId,
        commandType: command.type,
        cause: refusalMessage,
      });
    }
  },
);

export const assertCommandAllowed = (command: OrchestrationV2Command) => {
  switch (command.type) {
    case "message.dispatch":
    case "queued-run.edit":
    case "queued-message.promote-to-steer":
    case "queued-run.start":
    case "queue.resume":
    case "prepared-run.retry":
      return assertThreadAllowed(command);
    default:
      return Effect.void;
  }
};
