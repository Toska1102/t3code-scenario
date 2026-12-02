import {
  OrganizationFailure,
  RoleMemory,
  RoleMemoryHistory,
  SavedOrganization,
  SavedRoleMemory,
  SaveOrganizationRequest,
  SaveRoleMemoryRequest,
  SaveRolePromptRequest,
  StoredOrganization,
  organizationPath,
  roleMemoryPath,
  rolePromptPath,
} from "@t3tools/contracts/workbenchOrganization";
import * as Schema from "effect/Schema";

export class OrganizationHttpError extends Schema.TaggedError<OrganizationHttpError>()(
  "OrganizationHttpError",
  { status: Schema.Number, ...OrganizationFailure.fields.error.fields },
) {}

const isOrganizationFailure = Schema.is(OrganizationFailure);
export const isOrganizationHttpError = Schema.is(OrganizationHttpError);
const encodeSaveOrganization = Schema.encodeSync(SaveOrganizationRequest);
const encodeSaveRolePrompt = Schema.encodeSync(SaveRolePromptRequest);
const encodeSaveRoleMemory = Schema.encodeSync(SaveRoleMemoryRequest);
const decodeRoleMemory = Schema.decodeUnknownSync(RoleMemory);
const decodeRoleMemoryHistory = Schema.decodeUnknownSync(RoleMemoryHistory);
const decodeSavedRoleMemory = Schema.decodeUnknownSync(SavedRoleMemory);
const decodeStoredOrganization = Schema.decodeUnknownSync(StoredOrganization);
const decodeSavedOrganization = Schema.decodeUnknownSync(SavedOrganization);

async function readResponse<Value>(response: Response, decode: (input: unknown) => Value) {
  if (!response.ok) {
    const body: unknown = await response.json().catch(() => null);
    const error = isOrganizationFailure(body)
      ? body.error
      : { code: "http_error", message: `Organization request failed (${response.status}).` };
    throw new OrganizationHttpError({ status: response.status, ...error });
  }
  return decode(await response.json());
}

export function createOrganizationClient(fetcher: typeof fetch = fetch) {
  return {
    async get(teamId: string): Promise<StoredOrganization> {
      return readResponse(
        await fetcher(organizationPath(teamId), {
          credentials: "include",
          cache: "no-store",
        }),
        decodeStoredOrganization,
      );
    },
    async saveRolePrompt(teamId: string, nodeId: string, input: SaveRolePromptRequest) {
      return readResponse(
        await fetcher(rolePromptPath(teamId, nodeId), {
          method: "PUT",
          credentials: "include",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(encodeSaveRolePrompt(input)),
        }),
        decodeStoredOrganization,
      );
    },
    async getRoleMemory(teamId: string, nodeId: string, signal?: AbortSignal) {
      return readResponse(
        await fetcher(roleMemoryPath(teamId, nodeId), {
          credentials: "include",
          cache: "no-store",
          signal: signal ?? null,
        }),
        decodeRoleMemory,
      );
    },
    async getRoleMemoryHistory(
      teamId: string,
      nodeId: string,
      beforeRevision: number,
      signal: AbortSignal,
    ) {
      return readResponse(
        await fetcher(`${roleMemoryPath(teamId, nodeId)}?beforeRevision=${beforeRevision}`, {
          credentials: "include",
          cache: "no-store",
          signal,
        }),
        decodeRoleMemoryHistory,
      );
    },
    async saveRoleMemory(teamId: string, nodeId: string, input: SaveRoleMemoryRequest) {
      return readResponse(
        await fetcher(roleMemoryPath(teamId, nodeId), {
          method: "PUT",
          credentials: "include",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(encodeSaveRoleMemory(input)),
        }),
        decodeSavedRoleMemory,
      );
    },
    async save(teamId: string, input: SaveOrganizationRequest) {
      return readResponse(
        await fetcher(organizationPath(teamId), {
          method: "PUT",
          credentials: "include",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(encodeSaveOrganization(input)),
        }),
        decodeSavedOrganization,
      );
    },
  };
}

export async function loadOrganizationEditor(teamId: string, client = createOrganizationClient()) {
  const stored = await client.get(teamId);
  return {
    team: { id: teamId, ...stored.team },
    revision: stored.revision,
    organization: stored.organization,
    async onSave(input: SaveOrganizationRequest) {
      try {
        const result = await client.save(teamId, input);
        return { ok: true as const, revision: result.revision };
      } catch (error) {
        if (isOrganizationHttpError(error)) {
          return {
            ok: false as const,
            message: error.message,
            ...(error.issues ? { issues: [...error.issues] } : {}),
          };
        }
        return {
          ok: false as const,
          message: error instanceof Error ? error.message : "The organization could not be saved.",
        };
      }
    },
  };
}
