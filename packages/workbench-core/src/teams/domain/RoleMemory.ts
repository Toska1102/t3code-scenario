export interface LearnedMemorySource {
  kind: "feedback" | "retrospective";
  id: string;
  actor: string;
  projectId: string;
  taskId: string;
  taskKind?: "manual";
  stepId?: string;
  attempt?: number;
}

interface RoleMemoryEntry {
  id: string;
  content: string;
  taskType?: string;
  kind: "manual" | LearnedMemorySource["kind"];
  revision: number;
}

export interface RoleMemoryRevision {
  revision: number;
  organizationRevision: number;
  content: string | null;
  source: { kind: "manual"; actor: string } | LearnedMemorySource;
  withdrawsRevision: number | null;
  entries?: readonly RoleMemoryEntry[];
}

export type MemoryOperation =
  | { kind: "skip" }
  | { kind: "add"; content: string }
  | { kind: "replace"; entryId: string; content: string }
  | { kind: "withdraw"; entryId: string };

export function roleMemoryEntries(
  current: RoleMemoryRevision | undefined,
): readonly RoleMemoryEntry[] {
  return (
    current?.entries ??
    (current?.content
      ? [
          {
            id: `manual/${current.revision}`,
            content: current.content,
            kind: "manual",
            revision: current.revision,
          },
        ]
      : [])
  );
}

export function rankRoleMemory(current: RoleMemoryRevision, taskType: string | undefined) {
  const matches = (entry: RoleMemoryEntry) => taskType !== undefined && entry.taskType === taskType;
  return [...roleMemoryEntries(current)].sort(
    (left, right) =>
      Number(matches(right)) - Number(matches(left)) ||
      Number(right.kind === "feedback") - Number(left.kind === "feedback") ||
      right.revision - left.revision ||
      left.id.localeCompare(right.id),
  );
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

export function learnRoleMemory(
  current: RoleMemoryRevision | undefined,
  expectedRevision: number,
  operation: Exclude<MemoryOperation, { kind: "skip" }>,
  source: LearnedMemorySource,
  organizationRevision: number,
  taskType: string | undefined,
) {
  const existing = roleMemoryEntries(current);
  const target = operation.kind === "add" ? undefined : operation.entryId;
  if (target !== undefined && !existing.some(({ id }) => id === target)) return null;
  const remaining = existing.filter(({ id }) => id !== target);
  const entries =
    operation.kind === "withdraw"
      ? remaining
      : [
          ...remaining,
          {
            id: target ?? source.id,
            content: operation.content,
            kind: source.kind,
            revision: expectedRevision + 1,
            ...(taskType && { taskType }),
          },
        ];
  const revision = reviseRoleMemory(
    current,
    expectedRevision,
    entries.length ? entries.map(({ content }) => content).join("\n\n") : null,
    source,
    organizationRevision,
  );
  return (
    revision && {
      ...revision,
      entries,
      withdrawsRevision: operation.kind === "withdraw" ? expectedRevision : null,
    }
  );
}
