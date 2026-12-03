import { goalStepId } from "./taskDetailProjection";
import type { ComposerContext, ComposerStep } from "./taskComposer.logic";

interface Organization {
  readonly rootNodeId: string;
  readonly nodes: readonly {
    readonly id: string;
    readonly name: string;
    readonly assignee: { readonly kind: string } | null;
  }[];
}

const composerStatus = (status: unknown): ComposerStep["status"] => {
  switch (status) {
    case "succeeded":
      return "done";
    case "failed":
      return "failed";
    case "running":
      return "running";
    case "waiting_review":
      return "waiting-review";
    case "waiting_input":
      return "blocked";
    default:
      return "pending";
  }
};

/**
 * The composer's view of one task: the real root role, the roles an agent
 * answers for, and only the steps of the current run with their current
 * attempt. Nothing here is guessed from the typed text.
 */
export function taskComposerContext(input: {
  taskId: string;
  title: string;
  steps: readonly Record<string, unknown>[];
  organization: Organization | undefined;
  /** The root role name the task already reported, used before the team is read. */
  rootName?: string | undefined;
}): ComposerContext {
  const rootName = input.rootName === undefined ? undefined : { name: input.rootName };
  const nodes = input.organization?.nodes ?? [];
  const rootNode = nodes.find((node) => node.id === input.organization?.rootNodeId);
  const roles = nodes
    .filter((node) => node.assignee?.kind === "agent" && node.id !== rootNode?.id)
    .map((node) => ({ id: node.id, name: node.name }));
  const steps = input.steps.flatMap((step, index): ComposerStep[] => {
    const attempt = Number(step.attempt);
    if (!Number.isSafeInteger(attempt) || attempt < 1) return [];
    const status = composerStatus(step.status);
    if (status === "pending" && step.status === "cancelled") return [];
    const id = goalStepId(step, index);
    return [
      {
        id,
        title: String(step.title ?? step.name ?? id),
        attempt,
        status,
      },
    ];
  });
  return {
    task: { taskId: input.taskId, title: input.title },
    rootRole: rootNode ? { id: rootNode.id, name: rootNode.name } : rootName,
    roles,
    steps,
  };
}
