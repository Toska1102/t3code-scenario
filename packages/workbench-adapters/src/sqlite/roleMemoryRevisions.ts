import type * as NodeSqlite from "node:sqlite";
import type { RoleMemoryRevision } from "../../../workbench-core/src/teams/domain/RoleMemory.ts";

export type MemoryRow = Omit<RoleMemoryRevision, "source" | "entries"> & {
  source: string;
  nodeId: string;
};

export const memoryColumns = `node_id AS nodeId, revision, organization_revision AS organizationRevision,
    content, source, withdraws_revision AS withdrawsRevision`;

export function decodeMemory({
  revision,
  organizationRevision,
  content,
  source,
  withdrawsRevision,
}: MemoryRow): RoleMemoryRevision {
  const { entries, ...provenance } = JSON.parse(source) as RoleMemoryRevision["source"] &
    Pick<RoleMemoryRevision, "entries">;
  return {
    revision,
    organizationRevision,
    content,
    source: provenance,
    withdrawsRevision,
    ...(entries && { entries }),
  };
}

export function openRoleMemoryRevisions(db: NodeSqlite.DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS workbench_role_memory_revisions (
    team_id TEXT NOT NULL REFERENCES workbench_teams(id),
    node_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    organization_revision INTEGER NOT NULL,
    request_id TEXT NOT NULL,
    content TEXT,
    source TEXT NOT NULL,
    withdraws_revision INTEGER,
    PRIMARY KEY(team_id, node_id, revision),
    UNIQUE(team_id, request_id),
    FOREIGN KEY(team_id, organization_revision) REFERENCES workbench_organization_revisions(team_id, revision)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS workbench_role_memory_by_organization_revision
    ON workbench_role_memory_revisions(team_id, organization_revision)`);
  const current = db.prepare(`SELECT ${memoryColumns} FROM workbench_role_memory_revisions
    WHERE team_id = ? AND node_id = ? ORDER BY revision DESC LIMIT 1`);
  const atRevision = db.prepare(`SELECT ${memoryColumns} FROM workbench_role_memory_revisions
    WHERE team_id = ? AND node_id = ? AND revision = ?`);
  return (teamId: string, nodeId: string, revision?: number) => {
    const row = (
      revision === undefined
        ? current.get(teamId, nodeId)
        : atRevision.get(teamId, nodeId, revision)
    ) as MemoryRow | undefined;
    return row && decodeMemory(row);
  };
}
