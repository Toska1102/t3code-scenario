import { reviseRoleMemory, type RoleMemoryRevision } from "../domain/RoleMemory.ts";
import type { StoredOrganization } from "../organization/SaveOrganization.ts";

interface RoleMemoryKey {
  teamId: string;
  nodeId: string;
}

export interface SaveRoleMemoryCommand extends RoleMemoryKey {
  requestId: string;
  expectedRevision: number;
  content: string | null;
  actor: string;
}

interface RoleMemoryCurrent {
  loadOrganization(): StoredOrganization | null;
  loadCurrentRevision(): RoleMemoryRevision | undefined;
}

interface RoleMemoryRead extends RoleMemoryCurrent {
  listRevisions(beforeRevision: number, limit: number): readonly RoleMemoryRevision[];
}

interface RoleMemoryWrite extends RoleMemoryCurrent {
  loadReceipt(requestId: string): (RoleMemoryRevision & { nodeId: string }) | undefined;
  loadOrganizationRevision(revision: number): StoredOrganization | null;
  insertOrganizationRevision(stored: StoredOrganization): void;
  insertRevision(requestId: string, record: RoleMemoryRevision): void;
}

export interface RoleMemoryRepository {
  readOrganizationRevision(
    teamId: string,
    revision: number,
  ): Promise<
    | (StoredOrganization & { memoryChanges: readonly (RoleMemoryRevision & { nodeId: string })[] })
    | null
  >;
  readRoleMemory<Result>(
    key: RoleMemoryKey,
    operation: (store: RoleMemoryRead) => Result,
  ): Promise<Result>;
  transactRoleMemory<Result>(
    key: RoleMemoryKey,
    operation: (store: RoleMemoryWrite) => Result,
  ): Promise<Result>;
}

function hasRole(store: RoleMemoryRead, nodeId: string) {
  return store.loadOrganization()?.organization.nodes.some(({ id }) => id === nodeId);
}

export function loadRoleMemory(repository: RoleMemoryRepository, key: RoleMemoryKey) {
  return repository.readRoleMemory(key, (store) =>
    hasRole(store, key.nodeId) ? { current: store.loadCurrentRevision() ?? null } : null,
  );
}

const historyPageSize = 20;

export function loadRoleMemoryHistory(
  repository: RoleMemoryRepository,
  key: RoleMemoryKey,
  beforeRevision: number,
) {
  return repository.readRoleMemory(key, (store) => {
    if (!hasRole(store, key.nodeId)) return null;
    const page = store.listRevisions(beforeRevision, historyPageSize + 1);
    const revisions = page.slice(0, historyPageSize);
    return {
      revisions,
      nextCursor: page.length > historyPageSize ? revisions.at(-1)!.revision : null,
    };
  });
}

export function saveRoleMemory(repository: RoleMemoryRepository, command: SaveRoleMemoryCommand) {
  const { nodeId, requestId, expectedRevision, content, actor } = command;
  return repository.transactRoleMemory(command, (store) => {
    const current = store.loadOrganization();
    if (!current) return { kind: "roleMissing" } as const;

    const receipt = store.loadReceipt(requestId);
    if (receipt) {
      const { nodeId: receiptNodeId, ...record } = receipt;
      if (
        receiptNodeId !== nodeId ||
        record.revision !== expectedRevision + 1 ||
        record.content !== content
      ) {
        return { kind: "requestReused" } as const;
      }
      return {
        kind: "saved",
        stored: store.loadOrganizationRevision(record.organizationRevision)!,
        memory: { current: record },
      } as const;
    }

    if (!current.organization.nodes.some(({ id }) => id === nodeId)) {
      return { kind: "roleMissing" } as const;
    }
    const previous = store.loadCurrentRevision();
    const stored = { ...current, revision: current.revision + 1 };
    const record = reviseRoleMemory(
      previous,
      expectedRevision,
      content,
      { kind: "manual", actor },
      stored.revision,
    );
    if (!record) return { kind: "memoryChanged", current: previous } as const;

    store.insertOrganizationRevision(stored);
    store.insertRevision(requestId, record);
    return { kind: "saved", stored, memory: { current: record } } as const;
  });
}
