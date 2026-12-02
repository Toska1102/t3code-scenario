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

export interface RolePromptRepository {
  publishRolePrompt(
    command: SaveRolePromptCommand,
    merge: (
      base: StoredOrganization | null,
      current: StoredOrganization,
    ) => ReturnType<typeof applyRolePrompt>,
  ): Promise<SaveRolePromptResult>;
}

export function saveRolePrompt(repository: RolePromptRepository, command: SaveRolePromptCommand) {
  return repository.publishRolePrompt(command, (base, current) =>
    applyRolePrompt(
      base?.organization ?? null,
      current.organization,
      command.nodeId,
      command.prompt,
    ),
  );
}
