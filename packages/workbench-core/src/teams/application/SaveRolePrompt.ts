import { applyRolePrompt } from "../domain/RolePrompt.ts";
import type { StoredOrganization } from "../organization/SaveOrganization.ts";

export interface SaveRolePromptCommand {
  teamId: string;
  nodeId: string;
  requestId: string;
  expectedRevision: number;
  prompt: string;
}

export type SaveRolePromptResult =
  | { kind: "saved"; stored: StoredOrganization }
  | { kind: "promptChanged"; currentRevision: number; currentPrompt: string | undefined }
  | { kind: "requestReused" }
  | { kind: "teamMissing" };

interface RolePromptReceipt {
  nodeId: string;
  baseRevision: number;
  revision: number;
}

interface RolePromptTransaction {
  loadCurrent(): StoredOrganization | null;
  loadInitial(): StoredOrganization | null;
  loadRevision(revision: number): StoredOrganization | null;
  loadReceipt(requestId: string): RolePromptReceipt | undefined;
  insertRevision(stored: StoredOrganization): void;
  insertReceipt(requestId: string, receipt: RolePromptReceipt): void;
}

export interface RolePromptRepository {
  transactRolePrompt<Result>(
    teamId: string,
    operation: (store: RolePromptTransaction) => Result,
  ): Promise<Result>;
}

export function saveRolePrompt(
  repository: RolePromptRepository,
  { teamId, nodeId, requestId, expectedRevision, prompt }: SaveRolePromptCommand,
): Promise<SaveRolePromptResult> {
  return repository.transactRolePrompt(teamId, (store): SaveRolePromptResult => {
    const current = store.loadCurrent();
    if (!current) return { kind: "teamMissing" };

    const receipt = store.loadReceipt(requestId);
    if (receipt) {
      const saved = store.loadRevision(receipt.revision)!;
      const savedPrompt = saved.organization.nodes.find(
        (node) => node.id === receipt.nodeId,
      )!.prompt;
      if (
        receipt.nodeId !== nodeId ||
        receipt.baseRevision !== expectedRevision ||
        savedPrompt !== prompt
      ) {
        return { kind: "requestReused" };
      }
      return { kind: "saved", stored: saved };
    }

    const base =
      expectedRevision === current.revision
        ? current
        : expectedRevision === 0
          ? store.loadInitial()
          : store.loadRevision(expectedRevision);
    const result = applyRolePrompt(
      base?.organization ?? null,
      current.organization,
      nodeId,
      prompt,
    );
    if (!result.ok) {
      return {
        kind: "promptChanged",
        currentRevision: current.revision,
        currentPrompt: result.currentPrompt,
      };
    }
    const revision = current.revision + 1;
    const stored = { team: current.team, organization: result.organization, revision };
    store.insertRevision(stored);
    store.insertReceipt(requestId, { nodeId, baseRevision: expectedRevision, revision });
    return { kind: "saved", stored };
  });
}
