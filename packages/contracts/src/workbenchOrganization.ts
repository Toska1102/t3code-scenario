import * as Schema from "effect/Schema";

export const ORGANIZATION_ROUTE = "/api/workbench/teams/:teamId/organization";

export const organizationPath = (teamId: string) =>
  `/api/workbench/teams/${encodeURIComponent(teamId)}/organization`;

export interface ConfigurationImpactTarget {
  teamId?: string;
  instanceId?: string;
  modelId?: string;
}

export interface ConfigurationImpact {
  nodes: { id: string; name: string; teamId: string }[];
  workflows: {
    id: string;
    name: string;
    projectId: string;
    projectName: string;
    nodeIds: string[];
  }[];
}

const strings = Schema.mutable(Schema.Array(Schema.String));
const revision = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
);

const assignee = Schema.NullOr(
  Schema.Union([
    Schema.Struct({ kind: Schema.Literal("person"), personId: Schema.String }),
    Schema.Struct({ kind: Schema.Literal("agent"), instanceId: Schema.String }),
  ]),
);

const reviewRule = Schema.Struct({
  id: Schema.String,
  taskType: Schema.String,
  reviewerNodeId: Schema.String,
  required: Schema.Boolean,
});

export const OrganizationDraft = Schema.Struct({
  rootNodeId: Schema.String,
  nodes: Schema.mutable(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        name: Schema.String,
        type: Schema.Literals(["role", "capability"]),
        responsibility: Schema.String,
        assignee,
        parentIds: strings,
        reviewRules: Schema.mutable(Schema.Array(reviewRule)),
        prompt: Schema.String,
        tools: Schema.NullOr(strings),
        tokenLimit: Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0))),
        models: strings,
      }),
    ),
  ),
});

const TeamInfo = Schema.Struct({ name: Schema.String, description: Schema.String });

export const SaveOrganizationRequest = Schema.Struct({
  expectedRevision: revision,
  team: TeamInfo,
  organization: OrganizationDraft,
});
export type SaveOrganizationRequest = typeof SaveOrganizationRequest.Type;

export const SaveRolePromptRequest = Schema.Struct({
  requestId: Schema.String,
  expectedRevision: revision,
  prompt: Schema.String,
});
export type SaveRolePromptRequest = typeof SaveRolePromptRequest.Type;

export const ROLE_PROMPT_ROUTE = `${ORGANIZATION_ROUTE}/nodes/:nodeId/prompt`;
export const rolePromptPath = (teamId: string, nodeId: string) =>
  `${organizationPath(teamId)}/nodes/${encodeURIComponent(nodeId)}/prompt`;

export const StoredOrganization = Schema.Struct({
  revision,
  team: TeamInfo,
  organization: OrganizationDraft,
});
export type StoredOrganization = typeof StoredOrganization.Type;
export type OrganizationRead = StoredOrganization & { defaultReviewerId?: string };

export const ROLE_MEMORY_ROUTE = `${ORGANIZATION_ROUTE}/nodes/:nodeId/memory`;
export const roleMemoryPath = (teamId: string, nodeId: string) =>
  `${organizationPath(teamId)}/nodes/${encodeURIComponent(nodeId)}/memory`;

export const SaveRoleMemoryRequest = Schema.Struct({
  requestId: Schema.String,
  expectedRevision: revision,
  content: Schema.NullOr(Schema.String),
});
export type SaveRoleMemoryRequest = typeof SaveRoleMemoryRequest.Type;

const roleMemoryRevision = Schema.Struct({
  revision,
  organizationRevision: revision,
  content: Schema.NullOr(Schema.String),
  source: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("manual"), actor: Schema.String }),
    Schema.Struct({
      kind: Schema.Literals(["feedback", "retrospective"]),
      id: Schema.String,
      actor: Schema.String,
      projectId: Schema.String,
      taskId: Schema.String,
      taskKind: Schema.optional(Schema.Literal("manual")),
      stepId: Schema.optional(Schema.String),
      attempt: Schema.optional(Schema.Number),
    }),
  ]),
  withdrawsRevision: Schema.NullOr(revision),
});
export type RoleMemoryRevision = typeof roleMemoryRevision.Type;

export const RoleMemory = Schema.Struct({ current: Schema.NullOr(roleMemoryRevision) });
export type RoleMemory = typeof RoleMemory.Type;

export const RoleMemoryHistory = Schema.Struct({
  revisions: Schema.Array(roleMemoryRevision),
  nextCursor: Schema.NullOr(revision),
});
export type RoleMemoryHistory = typeof RoleMemoryHistory.Type;

export const OrganizationRevisionDetails = Schema.Struct({
  ...StoredOrganization.fields,
  memoryChanges: Schema.Array(
    Schema.Struct({ ...roleMemoryRevision.fields, nodeId: Schema.String }),
  ),
});
export type OrganizationRevisionDetails = typeof OrganizationRevisionDetails.Type;

export const SavedRoleMemory = Schema.Struct({ stored: StoredOrganization, memory: RoleMemory });

export const SavedOrganization = Schema.Struct({ revision });

export const OrganizationIssue = Schema.Struct({
  code: Schema.Literals([
    "root_required",
    "multiple_roots",
    "duplicate_node_id",
    "missing_parent",
    "dangling_parent",
    "duplicate_parent",
    "self_parent",
    "cross_layer_parent",
    "cycle",
    "layer_limit",
    "name_required",
    "invalid_review_rule",
    "token_limit_invalid",
  ]),
  message: Schema.String,
  nodeId: Schema.optionalKey(Schema.String),
  parentId: Schema.optionalKey(Schema.String),
});

export const OrganizationFailure = Schema.Struct({
  error: Schema.Struct({
    code: Schema.String,
    message: Schema.String,
    issues: Schema.optionalKey(Schema.Array(OrganizationIssue)),
    expectedRevision: Schema.optionalKey(revision),
    currentRevision: Schema.optionalKey(revision),
    currentPrompt: Schema.optionalKey(Schema.String),
    currentMemory: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
});
