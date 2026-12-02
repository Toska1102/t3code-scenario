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

interface RoleMemoryRead {
  loadOrganization(): StoredOrganization | null;
  // The first revision is the effective value, including a withdrawal.
  listRevisions(): readonly RoleMemoryRevision[];
}

interface RoleMemoryWrite extends RoleMemoryRead {
  loadReceipt(requestId: string): (RoleMemoryRevision & { nodeId: string }) | undefined;
  loadOrganizationRevision(revision: number): StoredOrganization | null;
  insertOrganizationRevision(stored: StoredOrganization): void;
  insertRevision(requestId: string, record: RoleMemoryRevision): void;
}

export interface RoleMemoryRepository {
  readRoleMemory<Result>(
    key: RoleMemoryKey,
    operation: (store: RoleMemoryRead) => Result,
  ): Promise<Result>;
  transactRoleMemory<Result>(
    key: RoleMemoryKey,
    operation: (store: RoleMemoryWrite) => Result,
  ): Promise<Result>;
}

export function loadRoleMemory(repository: RoleMemoryRepository, key: RoleMemoryKey) {
  return repository.readRoleMemory(key, (store) => {
    const organization = store.loadOrganization();
    return organization?.organization.nodes.some(({ id }) => id === key.nodeId)
      ? { revisions: store.listRevisions() }
      : null;
  });
}

export function saveRoleMemory(repository: RoleMemoryRepository, command: SaveRoleMemoryCommand) {
  const { nodeId, requestId, expectedRevision, content, actor } = command;
  return repository.transactRoleMemory(command, (store) => {
    const current = store.loadOrganization();
    if (!current) return { kind: "roleMissing" } as const;

    const receipt = store.loadReceipt(requestId);
    if (receipt) {
      if (
        receipt.nodeId !== nodeId ||
        receipt.revision !== expectedRevision + 1 ||
        receipt.content !== content
      ) {
        return { kind: "requestReused" } as const;
      }
      return {
        kind: "saved",
        stored: store.loadOrganizationRevision(receipt.organizationRevision)!,
        memory: {
          revisions: store.listRevisions().filter(({ revision }) => revision <= receipt.revision),
        },
      } as const;
    }

    if (!current.organization.nodes.some(({ id }) => id === nodeId)) {
      return { kind: "roleMissing" } as const;
    }
    const revisions = store.listRevisions();
    const previous = revisions[0];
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
    return { kind: "saved", stored, memory: { revisions: [record, ...revisions] } } as const;
  });
}
