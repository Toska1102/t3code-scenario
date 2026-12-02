import type { OrganizationDraft } from "../organization/Organization.ts";

export function applyRolePrompt(
  base: OrganizationDraft | null,
  current: OrganizationDraft,
  nodeId: string,
  prompt: string,
) {
  const original = base?.nodes.find((node) => node.id === nodeId);
  const latest = current.nodes.find((node) => node.id === nodeId);
  if (!original || !latest || latest.prompt !== original.prompt) {
    return { ok: false as const, currentPrompt: latest?.prompt };
  }
  return {
    ok: true as const,
    organization: {
      ...current,
      nodes: current.nodes.map((node) => (node === latest ? { ...node, prompt } : node)),
    },
  };
}
