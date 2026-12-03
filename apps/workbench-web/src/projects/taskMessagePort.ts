import type { RequestWorkbenchGoalAdjustment } from "@t3tools/contracts";

import type { RootGoalSnapshot } from "./rootGoalClient";
import type { ComposerAction } from "./taskComposer.logic";

/** One classified task message, addressed by recipient and scope, not by text alone. */
export interface TaskMessageRequest {
  readonly requestId: string;
  readonly text: string;
  /** The root role receives the task's own queue; another role receives feedback. */
  readonly recipient: { readonly kind: "root" } | { readonly kind: "role"; readonly roleId: string };
  readonly mode: "message" | "feedback" | "step";
  readonly step:
    | { readonly stepId: string; readonly attempt: number; readonly action: ComposerAction }
    | null;
  /** Files the sender attached to this message; message-only files are not task materials. */
  readonly materialIds: readonly string[];
  /** A pinned or linked step a plain message answers about. */
  readonly focus?: { readonly stepId: string; readonly attempt: number } | undefined;
}

export interface UploadedAttachment {
  readonly materialId: string;
  readonly name: string;
}

/** Sends exactly one classified request; a rejection leaves the draft untouched. */
export interface TaskMessagePort {
  send(request: TaskMessageRequest): Promise<void>;
  /** Uploads one file for this message and returns the stored material identity. */
  upload(file: File, localId: string): Promise<UploadedAttachment>;
}

/** The existing task endpoints the unified box sends through. */
export interface TaskMessageClients {
  message(input: {
    text: string;
    requestId: string;
    materialIds?: readonly string[];
    focus?: { readonly stepId: string; readonly attempt: number };
  }): Promise<unknown>;
  submitRoleChat(input: {
    requestId: string;
    roleId: string;
    text: string;
    task: { taskId: string };
  }): Promise<unknown>;
  adjust(input: RequestWorkbenchGoalAdjustment): Promise<unknown>;
  upload(file: File, localId: string): Promise<UploadedAttachment>;
}

/** `adjust` keeps the step's role, dependencies and reviews pinned; only its work changes. */
const adjustmentActions: Record<ComposerAction, RequestWorkbenchGoalAdjustment["action"]> = {
  retry: "retry",
  redo: "redo",
  adjust: "replan",
};

const staleStep = () =>
  Object.assign(new Error("任务步骤已变化，请重新选择当前步骤。"), { status: 409 });

/**
 * Routes one classified task message to the endpoint that already owns that
 * mode. A step message reads the task first: the node and plan version come
 * from the server's current state, never from the composer, and a step that no
 * longer matches the selected attempt is refused instead of redirected.
 */
export function taskMessagePort(input: {
  projectId: string;
  taskId: string;
  readGoal(signal: AbortSignal): Promise<RootGoalSnapshot>;
  clients: TaskMessageClients;
}): TaskMessagePort {
  const { taskId, clients } = input;
  return {
    upload: (file, localId) => clients.upload(file, localId),
    async send(request: TaskMessageRequest) {
      if (request.mode === "feedback" && request.recipient.kind === "role") {
        await clients.submitRoleChat({
          requestId: request.requestId,
          roleId: request.recipient.roleId,
          text: request.text,
          task: { taskId },
        });
        return;
      }
      if (request.mode === "message" || request.step === null) {
        await clients.message({
          text: request.text,
          requestId: request.requestId,
          ...(request.materialIds.length > 0 && { materialIds: request.materialIds }),
          ...(request.focus !== undefined && { focus: request.focus }),
        });
        return;
      }
      const goal = await input.readGoal(new AbortController().signal);
      const step = goal.steps.find((entry) => entry.id === request.step!.stepId);
      const planVersionId = goal.execution?.workflowVersionId;
      const nodeId = step?.nodeId;
      if (
        step === undefined ||
        step.attempt !== request.step.attempt ||
        !planVersionId ||
        typeof nodeId !== "string"
      )
        throw staleStep();
      await clients.adjust({
        requestId: request.requestId,
        action: adjustmentActions[request.step.action],
        stepId: request.step.stepId,
        attempt: request.step.attempt,
        nodeId,
        planVersionId,
        text: request.text,
      });
    },
  };
}
