import type { OrganizationRead } from "@t3tools/contracts/workbenchOrganization";

import { goalStepStatus } from "./taskDetailProjection";
import type { ComposerContext, ComposerStep } from "./taskComposer.logic";

/** The exact organization shape the team endpoint decodes, including the required node type. */
type Organization = OrganizationRead["organization"];

// Reuse the task projection's step ladder; the composer only splits out blocking.
const composerStatus = (status: unknown): ComposerStep["status"] | "cancelled" => {
  const projected = goalStepStatus(status);
  return projected === "waiting-input" ? "blocked" : projected;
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
  /** The plan version of the current run, pinned with a step request for exact replay. */
  planVersionId?: string | undefined;
}): ComposerContext {
  const rootName = input.rootName === undefined ? undefined : { name: input.rootName };
  const nodes = input.organization?.nodes ?? [];
  const rootNode = nodes.find((node) => node.id === input.organization?.rootNodeId);
  // Match the canonical AI-role eligibility: a role node answered by an agent, not a capability.
  const roles = nodes
    .filter(
      (node) => node.type === "role" && node.assignee?.kind === "agent" && node.id !== rootNode?.id,
    )
    .map((node) => ({ id: node.id, name: node.name }));
  const steps = input.steps.flatMap((step, index): ComposerStep[] => {
    const attempt = Number(step.attempt);
    if (!Number.isSafeInteger(attempt) || attempt < 1) return [];
    const status = composerStatus(step.status);
    if (status === "cancelled") return [];
    // The run snapshot keys steps by `id`; match that first so the offered id is routable.
    const id = String(step.id ?? step.stepId ?? index);
    return [
      {
        id,
        title: String(step.title ?? step.name ?? id),
        attempt,
        status,
        nodeId: String(step.nodeId ?? ""),
      },
    ];
  });
  return {
    task: { taskId: input.taskId, title: input.title },
    rootRole: rootNode ? { id: rootNode.id, name: rootNode.name } : rootName,
    roles,
    steps,
    planVersionId: input.planVersionId,
  };
}
