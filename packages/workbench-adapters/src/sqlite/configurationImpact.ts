import type * as NodeSqlite from "node:sqlite";
import type {
  ConfigurationImpact,
  ConfigurationImpactTarget,
} from "../../../contracts/src/workbenchOrganization.ts";
import type {
  WorkflowDraft,
  WorkflowVersionRecord,
} from "../../../workbench-contracts/src/workflow/types.ts";
import type { StoredOrganization } from "../../../workbench-core/src/teams/organization/SaveOrganization.ts";
import { applicableReviewRules } from "../../../workbench-core/src/workflow/members.ts";

export function readConfigurationImpact(
  db: NodeSqlite.DatabaseSync,
  target: ConfigurationImpactTarget,
): ConfigurationImpact {
  const result: ConfigurationImpact = { nodes: [], workflows: [] };
  const organizations = new Map<string, StoredOrganization["organization"]>();
  const tableExists = (name: string) =>
    db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
  const hasTombstones = tableExists("workbench_tombstones");
  const visibleTeam = hasTombstones
    ? "AND NOT EXISTS (SELECT 1 FROM workbench_tombstones d WHERE d.kind = 'team' AND d.id = r.team_id)"
    : "";
  const visibleProject = hasTombstones
    ? "AND NOT EXISTS (SELECT 1 FROM workbench_tombstones d WHERE d.kind = 'project' AND d.id = p.id)"
    : "";
  if (tableExists("workbench_organization_revisions")) {
    const rows = db
      .prepare(`SELECT team_id AS teamId, snapshot FROM workbench_organization_revisions r
      WHERE (? IS NULL OR team_id=?) AND revision=(SELECT MAX(revision) FROM workbench_organization_revisions WHERE team_id=r.team_id)
      ${visibleTeam} ORDER BY team_id`)
      .iterate(target.teamId ?? null, target.teamId ?? null);
    for (const row of rows) {
      const teamId = String(row.teamId);
      const { organization } = JSON.parse(String(row.snapshot)) as StoredOrganization;
      organizations.set(teamId, organization);
      for (const node of organization.nodes) {
        if (
          target.instanceId !== undefined &&
          (node.assignee?.kind !== "agent" || node.assignee.instanceId !== target.instanceId)
        )
          continue;
        if (target.modelId !== undefined && !node.models.includes(target.modelId)) continue;
        result.nodes.push({ id: node.id, name: node.name, teamId });
      }
    }
  }
  if (!tableExists("workbench_workflow_drafts")) return result;
  const workflows = new Map<string, ConfigurationImpact["workflows"][number]>();
  const sources = ["SELECT id AS workflow_id, project_id, snapshot FROM workbench_workflow_drafts"];
  if (tableExists("workbench_workflow_versions"))
    sources.push(`SELECT v.workflow_id, d.project_id, v.snapshot
    FROM workbench_workflow_versions v JOIN workbench_workflow_drafts d ON d.id=v.workflow_id`);
  const rows = db
    .prepare(`SELECT w.workflow_id AS workflowId, w.snapshot, p.id AS projectId, p.name AS projectName, p.team_id AS teamId
    FROM (${sources.join(" UNION ALL ")}) w JOIN workbench_projects p ON p.id=w.project_id
    WHERE (? IS NULL OR p.team_id=?) ${visibleProject} ORDER BY p.id, w.workflow_id`)
    .iterate(target.teamId ?? null, target.teamId ?? null);
  for (const row of rows) {
    const workflow = JSON.parse(String(row.snapshot)) as WorkflowDraft | WorkflowVersionRecord;
    const current = organizations.get(String(row.teamId));
    const bindings = new Map(
      current?.nodes.map((node) => [
        node.id,
        node.assignee?.kind === "agent" ? node.assignee.instanceId : undefined,
      ]),
    );
    const graph = "teamGraph" in workflow ? workflow.teamGraph : undefined;
    if (graph) {
      for (const node of graph.nodes)
        bindings.set(node.id, node.binding?.kind === "agent" ? node.binding.instanceId : undefined);
    }
    const referenced = new Set([
      ...(workflow.memberIds ?? []),
      ...workflow.steps.map((step) => step.ownerId),
    ]);
    if (graph) {
      for (const rule of applicableReviewRules(graph, workflow.name)) {
        if (referenced.has(rule.ownerNodeId)) referenced.add(rule.reviewerNodeId);
      }
    } else {
      for (const node of current?.nodes ?? []) {
        if (!referenced.has(node.id)) continue;
        for (const rule of node.reviewRules) {
          if (rule.required && workflow.name.includes(rule.taskType))
            referenced.add(rule.reviewerNodeId);
        }
      }
    }
    const nodeIds = [...referenced].filter((nodeId) => {
      if (target.instanceId !== undefined && bindings.get(nodeId) !== target.instanceId)
        return false;
      return (
        target.modelId === undefined ||
        workflow.steps.some(
          (step) =>
            step.ownerId === nodeId &&
            step.mode === "execution" &&
            step.config.model === target.modelId,
        )
      );
    });
    if (nodeIds.length === 0) continue;
    const key = JSON.stringify([row.projectId, row.workflowId]);
    const existing = workflows.get(key);
    if (existing) existing.nodeIds = [...new Set([...existing.nodeIds, ...nodeIds])];
    else
      workflows.set(key, {
        id: String(row.workflowId),
        name: workflow.name,
        projectId: String(row.projectId),
        projectName: String(row.projectName),
        nodeIds,
      });
  }
  result.workflows = [...workflows.values()];
  return result;
}
