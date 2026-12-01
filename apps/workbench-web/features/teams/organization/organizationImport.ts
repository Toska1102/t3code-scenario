import {
  parseOrganizationYaml,
  serializeOrganizationYaml,
} from "@t3tools/workbench-adapters/organization-yaml";
import type { OrganizationDraft } from "../../../../../packages/workbench-core/src/teams/organization/index.ts";

interface LocalImportAgent {
  readonly id: string;
  readonly provider?: string;
  readonly available: boolean;
  readonly models?: readonly string[];
  readonly preferred?: boolean;
}

export function parseImportedOrganization(
  text: string,
  agents: readonly LocalImportAgent[],
):
  | { ok: true; organization: OrganizationDraft; team: { name: string; description: string } }
  | { ok: false; issues: Array<{ field: string; message: string }> } {
  const parsed = parseOrganizationYaml(text);
  if (!parsed.ok) return parsed;
  const candidates = agents.filter((agent) => agent.available && agent.models?.length);
  const organization = {
    ...parsed.organization,
    nodes: parsed.organization.nodes.map((node) => {
      const provider = parsed.agentProviderHints.get(node.id);
      if (!provider) return node;
      const agent =
        candidates.find((instance) => instance.provider === provider && instance.preferred) ??
        candidates.find((instance) => instance.provider === provider);
      const models = agent?.models;
      if (!agent || !models?.length) return node;
      const preferredModels = node.models.filter((model) => models.includes(model));
      return {
        ...node,
        assignee: { kind: "agent" as const, instanceId: agent.id },
        models: preferredModels.length ? preferredModels : models.slice(0, 1),
      };
    }),
  };
  return { ok: true, organization, team: parsed.team };
}

export function serializeOrganizationForExport(
  organization: OrganizationDraft,
  team: { name: string; description: string },
): string {
  return serializeOrganizationYaml(organization, team);
}
