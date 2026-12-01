import type { OrgNode } from "../../../../../packages/workbench-core/src/teams/organization/Organization.ts";
import type { StoredOrganization } from "../../../../../packages/workbench-core/src/teams/organization/SaveOrganization.ts";

const nodeFields = [
  "name",
  "type",
  "responsibility",
  "assignee",
  "parentIds",
  "reviewRules",
  "prompt",
  "tools",
  "tokenLimit",
  "models",
] satisfies (keyof OrgNode)[];

export function rebaseOrganization(
  base: StoredOrganization,
  edited: Omit<StoredOrganization, "revision">,
  latest: StoredOrganization,
  preferLocal: boolean,
) {
  const conflicts = new Set<string>();
  function resolve<Value>(original: Value, local: Value, remote: Value, label: string): Value {
    const before = JSON.stringify(original);
    const ours = JSON.stringify(local);
    const theirs = JSON.stringify(remote);
    if (ours === before) return remote;
    if (theirs === before || ours === theirs) return local;
    conflicts.add(label);
    return preferLocal ? local : remote;
  }

  const previousNodes = new Map(base.organization.nodes.map((node) => [node.id, node]));
  const localNodes = new Map(edited.organization.nodes.map((node) => [node.id, node]));
  const latestNodes = new Map(latest.organization.nodes.map((node) => [node.id, node]));
  const nodes: OrgNode[] = [];
  for (const id of new Set([
    ...latestNodes.keys(),
    ...localNodes.keys(),
    ...previousNodes.keys(),
  ])) {
    const original = previousNodes.get(id);
    const local = localNodes.get(id);
    const remote = latestNodes.get(id);
    if (!original || !local || !remote) {
      const node = resolve(original, local, remote, id);
      if (node) nodes.push(node);
      continue;
    }
    const node = { ...remote };
    const mergeField = <Key extends keyof OrgNode>(key: Key) => {
      node[key] = resolve(original[key], local[key], remote[key], remote.name);
    };
    for (const key of nodeFields) mergeField(key);
    nodes.push(node);
  }
  const rootNodeId = resolve(
    base.organization.rootNodeId,
    edited.organization.rootNodeId,
    latest.organization.rootNodeId,
    latest.organization.rootNodeId,
  );
  const team = {
    name: resolve(base.team.name, edited.team.name, latest.team.name, latest.team.name),
    description: resolve(
      base.team.description,
      edited.team.description,
      latest.team.description,
      latest.team.name,
    ),
  };
  return { team, organization: { rootNodeId, nodes }, conflicts: [...conflicts] };
}
