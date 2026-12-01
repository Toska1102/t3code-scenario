import {
  parseOrganizationYaml,
  serializeOrganizationYaml,
} from "@t3tools/workbench-adapters/organization-yaml";
import type { OrganizationDraft } from "../../../../../packages/workbench-core/src/teams/organization/index.ts";

export function parseImportedOrganization(
  text: string,
):
  | { ok: true; organization: OrganizationDraft; team: { name: string; description: string } }
  | { ok: false; issues: Array<{ field: string; message: string }> } {
  const parsed = parseOrganizationYaml(text);
  if (!parsed.ok) return parsed;
  return { ok: true, organization: parsed.organization, team: parsed.team };
}

export function serializeOrganizationForExport(
  organization: OrganizationDraft,
  team: { name: string; description: string },
): string {
  return serializeOrganizationYaml(organization, team);
}
