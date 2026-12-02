import { applyRolePrompt } from "../domain/RolePrompt.ts";
import type { StoredOrganization } from "../organization/SaveOrganization.ts";

export interface SaveRolePromptCommand {
  teamId: string;
  nodeId: string;
  requestId: string;
  expectedRevision: number;
  prompt: string;
}

export interface RolePromptRepository {
  publishRolePrompt(
    command: SaveRolePromptCommand,
    merge: (
      base: StoredOrganization | null,
      current: StoredOrganization,
    ) => StoredOrganization["organization"],
  ): Promise<StoredOrganization | null>;
}

// @effect-diagnostics-next-line extendsNativeError:off -- The Promise port rolls back on domain conflicts.
export class RolePromptConflictError extends Error {
  readonly currentRevision: number;
  readonly currentPrompt: string | undefined;

  constructor(currentRevision: number, currentPrompt: string | undefined) {
    super("The role prompt changed since you opened this revision.");
    this.currentRevision = currentRevision;
    this.currentPrompt = currentPrompt;
  }
}

// @effect-diagnostics-next-line extendsNativeError:off -- The Promise port reports a reused request ID.
export class RolePromptRequestConflictError extends Error {
  constructor() {
    super("This prompt save request ID was already used with different content.");
  }
}

export function saveRolePrompt(repository: RolePromptRepository, command: SaveRolePromptCommand) {
  return repository.publishRolePrompt(command, (base, current) => {
    const result = applyRolePrompt(
      base?.organization ?? null,
      current.organization,
      command.nodeId,
      command.prompt,
    );
    if (!result.ok) throw new RolePromptConflictError(current.revision, result.currentPrompt);
    return result.organization;
  });
}
