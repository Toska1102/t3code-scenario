import type * as NodeSqlite from "node:sqlite";
import { tombstoneTable } from "./tombstones.ts";
import {
  RevisionConflictError,
  type OrganizationRepository,
  type StoredOrganization,
} from "../../../workbench-core/src/teams/organization/SaveOrganization.ts";
import type { RolePromptRepository } from "../../../workbench-core/src/teams/application/SaveRolePrompt.ts";
import type { RoleMemoryRepository } from "../../../workbench-core/src/teams/application/RoleMemory.ts";
import type { RoleMemoryRevision } from "../../../workbench-core/src/teams/domain/RoleMemory.ts";

type TeamRow = { name: string; description: string | null };
type SnapshotRow = { revision: number; snapshot: string };
type MemoryRow = Omit<RoleMemoryRevision, "source"> & { source: string; nodeId: string };

function decodeMemory({
  revision,
  organizationRevision,
  content,
  source,
  withdrawsRevision,
}: MemoryRow): RoleMemoryRevision {
  return { revision, organizationRevision, content, source: JSON.parse(source), withdrawsRevision };
}

function decode(row: SnapshotRow): StoredOrganization {
  return { ...JSON.parse(row.snapshot), revision: row.revision };
}

export function readSqliteOrganizationRevision(
  db: NodeSqlite.DatabaseSync,
  teamId: string,
  revision: number,
): StoredOrganization | null {
  const row = db
    .prepare(
      "SELECT revision, snapshot FROM workbench_organization_revisions WHERE team_id = ? AND revision = ?",
    )
    .get(teamId, revision) as SnapshotRow | undefined;
  return row ? decode(row) : null;
}

export function openOrganizationRepository(db: NodeSqlite.DatabaseSync, actor: string) {
  db.exec(`${tombstoneTable};
  CREATE TABLE IF NOT EXISTS workbench_organization_revisions (
    team_id TEXT NOT NULL REFERENCES workbench_teams(id),
    revision INTEGER NOT NULL CHECK (revision > 0),
    snapshot TEXT NOT NULL,
    saved_by TEXT NOT NULL,
    PRIMARY KEY(team_id, revision)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS workbench_role_prompt_receipts (
    team_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    node_id TEXT NOT NULL,
    base_revision INTEGER NOT NULL,
    revision INTEGER NOT NULL,
    PRIMARY KEY(team_id, request_id),
    FOREIGN KEY(team_id, revision) REFERENCES workbench_organization_revisions(team_id, revision)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS workbench_role_memory_revisions (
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
  const teamById = db.prepare(`SELECT name, description FROM workbench_teams t WHERE id = ?
    AND NOT EXISTS (SELECT 1 FROM workbench_tombstones d WHERE d.kind = 'team' AND d.id = t.id)`);
  const latest = db.prepare(
    "SELECT revision, snapshot FROM workbench_organization_revisions WHERE team_id = ? ORDER BY revision DESC LIMIT 1",
  );
  const insert = db.prepare(
    "INSERT INTO workbench_organization_revisions(team_id,revision,snapshot,saved_by) VALUES (?,?,?,?)",
  );
  const update = db.prepare(
    "UPDATE workbench_teams SET name = ?, description = ?, updated_at = ?, updated_by = ? WHERE id = ?",
  );
  const promptReceipt =
    db.prepare(`SELECT node_id AS nodeId, base_revision AS baseRevision, revision
    FROM workbench_role_prompt_receipts WHERE team_id = ? AND request_id = ?`);
  const recordPromptReceipt = db.prepare(`INSERT INTO workbench_role_prompt_receipts
    (team_id, request_id, node_id, base_revision, revision) VALUES (?, ?, ?, ?, ?)`);
  const memoryColumns = `node_id AS nodeId, revision, organization_revision AS organizationRevision,
    content, source, withdraws_revision AS withdrawsRevision`;
  const currentMemory = db.prepare(`SELECT ${memoryColumns} FROM workbench_role_memory_revisions
    WHERE team_id = ? AND node_id = ? ORDER BY revision DESC LIMIT 1`);
  const memoryHistory = db.prepare(`SELECT ${memoryColumns} FROM workbench_role_memory_revisions
    WHERE team_id = ? AND node_id = ? AND revision < ? ORDER BY revision DESC LIMIT ?`);
  const memoryChanges = db.prepare(`SELECT ${memoryColumns} FROM workbench_role_memory_revisions
    WHERE team_id = ? AND organization_revision = ? ORDER BY node_id, revision`);
  const memoryReceipt = db.prepare(`SELECT ${memoryColumns} FROM workbench_role_memory_revisions
    WHERE team_id = ? AND request_id = ?`);
  const recordMemory = db.prepare(`INSERT INTO workbench_role_memory_revisions
    (team_id, node_id, revision, organization_revision, request_id, content, source, withdraws_revision)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);

  function initial(teamId: string, team: TeamRow): StoredOrganization {
    const id = `${teamId}/root`;
    return {
      revision: 0,
      team: { ...team, description: team.description ?? "" },
      organization: {
        rootNodeId: id,
        nodes: [
          {
            id,
            name: team.name,
            type: "role",
            responsibility: "",
            assignee: null,
            parentIds: [],
            reviewRules: [],
            prompt: "",
            tools: [],
            tokenLimit: null,
            models: [],
          },
        ],
      },
    };
  }

  function transaction<Value>(
    operation: () => Value,
    mode: "BEGIN IMMEDIATE" | "BEGIN" = "BEGIN IMMEDIATE",
  ): Value {
    db.exec(mode);
    try {
      const result = operation();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  function loadCurrent(teamId: string) {
    const team = teamById.get(teamId) as TeamRow | undefined;
    if (!team) return null;
    const row = latest.get(teamId) as SnapshotRow | undefined;
    return row ? decode(row) : initial(teamId, team);
  }

  function insertRevision(teamId: string, { revision, ...snapshot }: StoredOrganization) {
    insert.run(teamId, revision, JSON.stringify(snapshot), actor);
  }

  function roleMemoryStore(teamId: string, nodeId: string) {
    return {
      loadOrganization: () => loadCurrent(teamId),
      loadCurrentRevision: () => {
        const row = currentMemory.get(teamId, nodeId) as MemoryRow | undefined;
        return row && decodeMemory(row);
      },
    };
  }

  return {
    async load(teamId) {
      return loadCurrent(teamId);
    },
    async atRevision(teamId, revision) {
      return readSqliteOrganizationRevision(db, teamId, revision);
    },
    async save(teamId, expectedRevision, data) {
      return transaction(() => {
        if (!teamById.get(teamId)) throw new Error("找不到团队");
        const current = latest.get(teamId) as SnapshotRow | undefined;
        const currentRevision = current?.revision ?? 0;
        if (currentRevision !== expectedRevision) {
          throw new RevisionConflictError(expectedRevision, currentRevision);
        }
        const revision = currentRevision + 1;
        insert.run(teamId, revision, JSON.stringify(data), actor);
        // @effect-diagnostics-next-line globalDate:off -- The SQLite adapter records its wall-clock commit timestamp.
        update.run(data.team.name, data.team.description, new Date().toISOString(), actor, teamId);
        return { revision };
      });
    },
    async transactRolePrompt(teamId, operation) {
      return transaction(() =>
        operation({
          loadCurrent: () => loadCurrent(teamId),
          loadInitial: () => {
            const team = teamById.get(teamId) as TeamRow | undefined;
            return team ? initial(teamId, team) : null;
          },
          loadRevision: (revision) => readSqliteOrganizationRevision(db, teamId, revision),
          loadReceipt: (requestId) =>
            promptReceipt.get(teamId, requestId) as
              | { nodeId: string; baseRevision: number; revision: number }
              | undefined,
          insertRevision: (stored) => insertRevision(teamId, stored),
          insertReceipt: (requestId, { nodeId, baseRevision, revision }) => {
            recordPromptReceipt.run(teamId, requestId, nodeId, baseRevision, revision);
          },
        }),
      );
    },
    async readOrganizationRevision(teamId, revision) {
      return transaction(() => {
        if (!teamById.get(teamId)) return null;
        const stored = readSqliteOrganizationRevision(db, teamId, revision);
        if (!stored) return null;
        const rows = memoryChanges.all(teamId, revision) as MemoryRow[];
        return {
          ...stored,
          memoryChanges: rows.map((row) => ({ ...decodeMemory(row), nodeId: row.nodeId })),
        };
      }, "BEGIN");
    },
    async readRoleMemory({ teamId, nodeId }, operation) {
      return transaction(
        () =>
          operation({
            ...roleMemoryStore(teamId, nodeId),
            listRevisions: (beforeRevision, limit) =>
              (memoryHistory.all(teamId, nodeId, beforeRevision, limit) as MemoryRow[]).map(
                decodeMemory,
              ),
          }),
        "BEGIN",
      );
    },
    async transactRoleMemory({ teamId, nodeId }, operation) {
      return transaction(() =>
        operation({
          ...roleMemoryStore(teamId, nodeId),
          loadReceipt: (requestId) => {
            const row = memoryReceipt.get(teamId, requestId) as MemoryRow | undefined;
            return row && { ...decodeMemory(row), nodeId: row.nodeId };
          },
          loadOrganizationRevision: (revision) =>
            readSqliteOrganizationRevision(db, teamId, revision),
          insertOrganizationRevision: (stored) => insertRevision(teamId, stored),
          insertRevision: (requestId, record) => {
            recordMemory.run(
              teamId,
              nodeId,
              record.revision,
              record.organizationRevision,
              requestId,
              record.content,
              JSON.stringify(record.source),
              record.withdrawsRevision,
            );
          },
        }),
      );
    },
  } satisfies OrganizationRepository &
    RolePromptRepository &
    RoleMemoryRepository & {
      atRevision(teamId: string, revision: number): Promise<StoredOrganization | null>;
    };
}
