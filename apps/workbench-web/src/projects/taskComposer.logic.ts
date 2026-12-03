/**
 * Parsing for the task's single message box. `@` picks the recipient, `/` a step
 * and action, `=` the whole task; recipient and scope never move each other.
 * Only steps of the current run are offered, never an old or foreign step.
 */

export interface ComposerRole {
  readonly id: string;
  readonly name: string;
}

export interface ComposerStep {
  readonly id: string;
  readonly title: string;
  readonly attempt: number;
  readonly status: "pending" | "running" | "done" | "failed" | "blocked" | "waiting-review";
  /** The organization node the step runs on; pinned with the attempt for exact replay. */
  readonly nodeId: string;
}

export interface ComposerTask {
  readonly taskId: string;
  readonly title: string;
}

export interface ComposerContext {
  /** The real root role's name and id; the root is the default recipient of anything unaddressed. */
  readonly rootRole: { readonly id?: string; readonly name: string } | undefined;
  /** Roles an agent answers for, other than the root. */
  readonly roles: readonly ComposerRole[];
  readonly steps: readonly ComposerStep[];
  readonly task: ComposerTask;
  /** The plan version this run is pinned to, stored with a step request for exact replay. */
  readonly planVersionId?: string | undefined;
}

export type ComposerAction = "retry" | "redo" | "adjust";

/** What a step accepts, so the menu never offers an action that cannot run. */
export function actionsForStep(status: ComposerStep["status"]): readonly ComposerAction[] {
  switch (status) {
    case "failed":
      return ["retry", "redo", "adjust"];
    case "done":
      return ["redo", "adjust"];
    case "waiting-review":
      return ["adjust"];
    case "blocked":
      // Waiting for input is not failed, so retry would be refused; only redo or change it.
      return ["redo", "adjust"];
    case "running":
      return ["adjust"];
    default:
      return [];
  }
}

export type Trigger = {
  readonly kind: "role" | "step" | "task";
  readonly query: string;
  readonly start: number;
};

const triggerKinds = { "@": "role", "/": "step", "=": "task" } as const;

/**
 * Opens at the start of a word or immediately after East Asian text or punctuation.
 * An `@` inside an ASCII address remains ordinary text.
 */
export function detectTrigger(text: string, caret: number): Trigger | null {
  const before = text.slice(0, caret);
  const word =
    /(^|[\s\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}、，。！？：；])([@/=])([^\s@/=]*)$/u.exec(
      before,
    );
  if (!word) return null;
  const kind = triggerKinds[word[2] as keyof typeof triggerKinds];
  if (!kind) return null;
  const start = before.length - word[3]!.length - 1;
  return { kind, query: word[3]!, start };
}

export interface StepTarget {
  readonly stepId: string;
  /** The attempt the user picked; 0 means a legacy draft stored before attempts were pinned. */
  readonly attempt: number;
  readonly action: ComposerAction;
}

export type RoleIntent = "question" | "feedback";

export interface TaskDraft {
  readonly text: string;
  readonly roleId: string | null;
  readonly step: StepTarget | null;
  readonly taskScope: boolean;
  /** Whether a chosen role receives an ordinary question or explicit role feedback. */
  readonly intent: RoleIntent;
  /** A submitted-but-unconfirmed request: retrying reuses this exact request id. */
  readonly pending?: string | undefined;
  /** Uploaded materials explicitly promoted into the replanned version. */
  readonly promotedMaterialIds?: readonly string[] | undefined;
}

const emptyTaskDraft: TaskDraft = {
  text: "",
  roleId: null,
  step: null,
  taskScope: false,
  intent: "question",
  promotedMaterialIds: [],
};

const isAction = (value: unknown): value is ComposerAction =>
  value === "retry" || value === "redo" || value === "adjust";

export function decodeTaskDraft(value: string | null): TaskDraft {
  if (value === null) return emptyTaskDraft;
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed === null || typeof parsed !== "object") return emptyTaskDraft;
    const { text, roleId, step, taskScope, intent, pending, promotedMaterialIds } =
      parsed as Record<string, unknown>;
    if (typeof text !== "string") return emptyTaskDraft;
    const target =
      step !== null && typeof step === "object" ? (step as Record<string, unknown>) : null;
    return {
      text,
      roleId: typeof roleId === "string" ? roleId : null,
      taskScope: taskScope === true,
      intent: intent === "feedback" ? "feedback" : "question",
      promotedMaterialIds: Array.isArray(promotedMaterialIds)
        ? promotedMaterialIds.filter((id): id is string => typeof id === "string")
        : [],
      step:
        target !== null && typeof target.stepId === "string" && isAction(target.action)
          ? {
              stepId: target.stepId,
              attempt:
                Number.isSafeInteger(target.attempt) && (target.attempt as number) > 0
                  ? (target.attempt as number)
                  : 0,
              action: target.action,
            }
          : null,
      ...(typeof pending === "string" && pending !== "" && { pending }),
    };
  } catch {
    return emptyTaskDraft;
  }
}

export const encodeTaskDraft = (draft: TaskDraft): string => JSON.stringify(draft);

/** The server resolves the real root role; its name is shown once known. */
type ComposerRecipient =
  | { readonly kind: "root"; readonly name: string | undefined }
  | { readonly kind: "role"; readonly roleId: string; readonly name: string }
  | { readonly kind: "unresolved"; readonly roleId: string };

interface TaskDraftReading {
  /** The root role that actually receives an unaddressed message. */
  readonly recipient: ComposerRecipient;
  readonly scope: { readonly kind: "message" | "question" | "feedback" | "step" | "task" };
  readonly step: {
    readonly stepId: string;
    readonly title: string;
    readonly attempt: number;
    readonly action: ComposerAction;
    readonly nodeId: string;
  } | null;
  /** Set while the send needs a correction before it can be routed. */
  readonly correction: "replan-needs-root" | "step-needs-root" | "role-unavailable" | null;
  /** A stored step that is no longer in this run: it must be reselected, never sent as chat. */
  readonly staleStep: boolean;
}

export function readTaskDraft(draft: TaskDraft, context: ComposerContext): TaskDraftReading {
  const root = context.rootRole;
  const selected = context.roles.find((role) => role.id === draft.roleId);
  // An explicit role never silently falls back to the root: while the team is still
  // loading, or after the role is removed, the send waits for the user to correct it.
  const recipient: ComposerRecipient =
    draft.roleId === null
      ? { kind: "root", name: root?.name }
      : selected !== undefined
        ? { kind: "role", roleId: selected.id, name: selected.name }
        : { kind: "unresolved", roleId: draft.roleId };
  const found =
    draft.step === null
      ? undefined
      : context.steps.find((entry) => entry.id === draft.step!.stepId);
  // Keep the attempt the user picked; a legacy draft without one adopts the current attempt.
  const pinnedAttempt =
    draft.step === null || draft.step.attempt === 0 ? found?.attempt : draft.step.attempt;
  const step =
    found === undefined || draft.step === null || pinnedAttempt === undefined
      ? null
      : {
          stepId: found.id,
          title: found.title,
          attempt: pinnedAttempt,
          action: draft.step.action,
          nodeId: found.nodeId,
        };
  const correction =
    recipient.kind === "unresolved"
      ? ("role-unavailable" as const)
      : recipient.kind === "role" && step !== null
        ? ("step-needs-root" as const)
        : draft.taskScope && recipient.kind === "role"
          ? ("replan-needs-root" as const)
          : null;
  const scope =
    step !== null
      ? ("step" as const)
      : draft.taskScope
        ? ("task" as const)
        : recipient.kind === "role"
          ? draft.intent === "feedback"
            ? ("feedback" as const)
            : ("question" as const)
          : ("message" as const);
  return {
    recipient,
    scope: { kind: scope },
    step,
    correction,
    staleStep:
      draft.step !== null &&
      (found === undefined ||
        (draft.step.attempt > 0 && found.attempt !== draft.step.attempt) ||
        !actionsForStep(found.status).includes(draft.step.action)),
  };
}

interface ComposerCandidate {
  readonly key: string;
  readonly label: string;
}

/** The rows the open candidate list shows, in the order the keyboard walks them. */
export function candidatesFor(trigger: Trigger, context: ComposerContext): ComposerCandidate[] {
  const matches = (label: string) => label.toLowerCase().includes(trigger.query.toLowerCase());
  switch (trigger.kind) {
    case "role":
      return context.roles
        .filter((role) => matches(role.name))
        .map((role) => ({
          key: role.id,
          label: role.name,
        }));
    case "step":
      // A step that accepts no action is not offered, so `/` cannot become a stray message.
      return context.steps
        .filter(
          (step) =>
            actionsForStep(step.status).length > 0 && (matches(step.title) || matches(step.id)),
        )
        .map((step) => ({ key: step.id, label: step.title }));
    case "task":
      return [{ key: context.task.taskId, label: context.task.title }];
  }
}

/** The next highlight for Up/Down, wrapping at both ends. */
export function moveHighlight(index: number, delta: number, count: number): number {
  if (count === 0) return -1;
  if (index < 0) return delta > 0 ? 0 : count - 1;
  return (index + delta + count) % count;
}
