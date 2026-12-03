import type { RequestWorkbenchGoalAdjustment } from "@t3tools/contracts";

import { LocalizedError, type Translate } from "../i18n/copy.ts";
import type { MaterialsDraftUploadItem } from "../files/materialsDraftController";
import type { RootGoalSnapshot } from "./rootGoalClient";
import type { ComposerAction } from "./taskComposer.logic";

/** How one task message is classified before it is routed. */
export type TaskMessageMode = "message" | "question" | "feedback" | "step" | "task";

/** One classified task message, addressed by recipient and scope, not by text alone. */
export interface TaskMessageRequest {
  readonly requestId: string;
  readonly text: string;
  /** The root role receives the task's own queue; another role receives a question or feedback. */
  readonly recipient:
    | { readonly kind: "root" }
    | { readonly kind: "role"; readonly roleId: string };
  readonly mode: TaskMessageMode;
  readonly step: {
    readonly stepId: string;
    readonly attempt: number;
    readonly action: ComposerAction;
    /** The org node and plan version the user picked, replayed verbatim so neither can drift. */
    readonly nodeId: string;
    readonly planVersionId: string;
  } | null;
  /** Files the sender attached to an ordinary message. */
  readonly materialIds: readonly string[];
  /** Message-only attachments for a replan planning turn; never task materials. */
  readonly planningMaterialIds?: readonly string[] | undefined;
  /** A pinned or linked step a plain message answers about. */
  readonly focus?: { readonly stepId: string; readonly attempt: number } | undefined;
  /** A replay of a submitted-but-unconfirmed request: the server resolves it idempotently. */
  readonly retry: boolean;
}

export interface UploadedAttachment {
  readonly materialId: string;
  readonly name: string;
}

/** Sends exactly one classified request; a rejection leaves the draft untouched. */
export interface TaskMessagePort {
  /** True only when a real structural sender is supplied; `=` stays blocked otherwise. */
  readonly supportsTaskChange: boolean;
  send(request: TaskMessageRequest, signal?: AbortSignal): Promise<void>;
  /** Uploads one file for this message, preserving a replacement's previousMaterialId. */
  upload(item: MaterialsDraftUploadItem): Promise<UploadedAttachment>;
}

/** The existing task endpoints the unified box sends through. */
export interface TaskMessageClients {
  message(input: {
    text: string;
    requestId: string;
    materialIds?: readonly string[];
    /** The composer asks for message-only attachments; the task's shared list stays untouched. */
    messageScopedMaterials?: true;
    focus?: { readonly stepId: string; readonly attempt: number };
  }): Promise<unknown>;
  submitRoleChat(input: {
    requestId: string;
    roleId: string;
    text: string;
    kind: "question" | "feedback";
    task: { taskId: string };
  }): Promise<unknown>;
  adjust(input: RequestWorkbenchGoalAdjustment): Promise<unknown>;
  /** A real structural sender, owned by the replan slice; absent until then. */
  changeTask?(input: {
    requestId: string;
    text: string;
    materialIds: readonly string[];
    planningMaterialIds?: readonly string[];
  }): Promise<unknown>;
  upload(item: MaterialsDraftUploadItem): Promise<UploadedAttachment>;
}

/** A refused send that the composer can act on. */
export type ComposerErrorCode =
  | "stale_step"
  | "task_change_unsupported"
  | "attachment_mode_unsupported"
  | "replan_message_unsupported";

export const isComposerError = (cause: unknown, code: ComposerErrorCode): boolean =>
  cause !== null &&
  typeof cause === "object" &&
  "code" in cause &&
  (cause as { code?: unknown }).code === code;

/** A refusal that carries both a code the composer acts on and localizable copy. */
const rejected = (code: ComposerErrorCode, messageFor: (t: Translate) => string) =>
  Object.assign(LocalizedError.make(messageFor), { name: "ComposerRejection", code, status: 409 });

export const staleStepError = () =>
  rejected("stale_step", (t) =>
    t("任务步骤已变化，请重新选择当前步骤。", "That step changed. Choose the current step again."),
  );
export const unsupportedTaskChangeError = () =>
  rejected("task_change_unsupported", (t) =>
    t("结构性调整将在下一版提供，暂不能发送。", "Structural changes arrive in a later slice."),
  );
export const attachmentModeError = () =>
  rejected("attachment_mode_unsupported", (t) =>
    t(
      "附件只随普通问答发送，请切回普通问答或移除附件。",
      "Attachments only travel with an ordinary message. Switch back to a question, or remove them.",
    ),
  );
const replanMessageError = () =>
  rejected("replan_message_unsupported", (t) =>
    t(
      "重规划暂停期间只能发普通问答；请移除定向步骤或附件，停妥恢复后再试。",
      "Only ordinary questions are available while replanning. Remove the step scope or attached files, then try again.",
    ),
  );

/** `adjust` keeps the step's role, dependencies and reviews pinned; only its work changes. */
const adjustmentActions: Record<ComposerAction, RequestWorkbenchGoalAdjustment["action"]> = {
  retry: "retry",
  redo: "redo",
  adjust: "replan",
};

/**
 * Routes one classified task message to the endpoint that already owns that
 * mode. A step message reads the task first: the node and plan version come
 * from the server's current state, never from the composer, and a step that no
 * longer matches the selected attempt is refused instead of redirected.
 */
export function taskMessagePort(input: {
  taskId: string;
  readGoal(signal: AbortSignal): Promise<RootGoalSnapshot>;
  clients: TaskMessageClients;
  /** The real root role id, used to keep ordinary Q&A alive while a replan pauses. */
  rootRoleId?: string | undefined;
  /** True while a task-level replan has paused the current round. */
  paused?: boolean | undefined;
}): TaskMessagePort {
  const { taskId, clients, rootRoleId, paused } = input;
  const structural = clients.changeTask;
  return {
    supportsTaskChange: structural !== undefined,
    upload: (item) => clients.upload(item),
    async send(request, signal) {
      if (request.mode === "message") {
        // While the round is paused, ordinary Q&A still answers through the
        // project role-chat path and writes nothing to the goal workflow.
        if (
          paused === true &&
          rootRoleId !== undefined &&
          request.focus === undefined &&
          request.materialIds.length === 0
        ) {
          await clients.submitRoleChat({
            requestId: request.requestId,
            roleId: rootRoleId,
            text: request.text,
            kind: "question",
            task: { taskId },
          });
          return;
        }
        // A paused round has no read-only path for a focused or attached message
        // yet, so refuse it instead of queueing a request that never runs.
        if (paused === true) throw replanMessageError();
        await clients.message({
          text: request.text,
          requestId: request.requestId,
          // Only an attached message asks for message-only semantics; a plain one is unchanged.
          ...(request.materialIds.length > 0 && {
            materialIds: request.materialIds,
            messageScopedMaterials: true as const,
          }),
          ...(request.focus !== undefined && { focus: request.focus }),
        });
        return;
      }
      if (request.mode === "question" || request.mode === "feedback") {
        if (request.recipient.kind !== "role") throw unsupportedTaskChangeError();
        if (request.materialIds.length > 0) throw attachmentModeError();
        await clients.submitRoleChat({
          requestId: request.requestId,
          roleId: request.recipient.roleId,
          text: request.text,
          kind: request.mode,
          task: { taskId },
        });
        return;
      }
      if (request.mode === "task") {
        if (structural === undefined) throw unsupportedTaskChangeError();
        await structural({
          requestId: request.requestId,
          text: request.text,
          materialIds: request.materialIds,
          ...(request.planningMaterialIds?.length && {
            planningMaterialIds: request.planningMaterialIds,
          }),
        });
        return;
      }
      if (request.step === null) throw staleStepError();
      if (request.materialIds.length > 0) throw attachmentModeError();
      // A replay sends the pinned identity so the server can resolve the original receipt; a
      // fresh selection is validated against the current run and refused if it moved.
      if (!request.retry) {
        const goal = await input.readGoal(signal ?? new AbortController().signal);
        const step = goal.steps.find((entry) => entry.id === request.step!.stepId);
        if (
          step === undefined ||
          step.attempt !== request.step.attempt ||
          String(step.nodeId ?? "") !== request.step.nodeId ||
          goal.execution?.workflowVersionId !== request.step.planVersionId
        )
          throw staleStepError();
      }
      await clients.adjust({
        requestId: request.requestId,
        action: adjustmentActions[request.step.action],
        stepId: request.step.stepId,
        attempt: request.step.attempt,
        nodeId: request.step.nodeId,
        planVersionId: request.step.planVersionId,
        text: request.text,
      });
    },
  };
}
