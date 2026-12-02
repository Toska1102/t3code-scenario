export interface RoleMemoryRevision {
  revision: number;
  organizationRevision: number;
  content: string | null;
  source: { kind: "manual"; actor: string };
  withdrawsRevision: number | null;
}

export function reviseRoleMemory(
  current: RoleMemoryRevision | undefined,
  expectedRevision: number,
  content: string | null,
  source: RoleMemoryRevision["source"],
  organizationRevision: number,
): RoleMemoryRevision | null {
  const revision = current?.revision ?? 0;
  if (expectedRevision !== revision || (content === null && current?.content == null)) {
    return null;
  }
  return {
    revision: revision + 1,
    organizationRevision,
    content,
    source,
    withdrawsRevision: content === null ? revision : null,
  };
}
