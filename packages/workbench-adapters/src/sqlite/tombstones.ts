import type * as NodeSqlite from "node:sqlite";

export const tombstoneTable = `CREATE TABLE IF NOT EXISTS workbench_tombstones (
  kind TEXT NOT NULL CHECK (kind IN ('team', 'project', 'goal', 'manual')),
  id TEXT NOT NULL,
  PRIMARY KEY (kind, id)
) WITHOUT ROWID`;

export function isWorkbenchHidden(
  db: NodeSqlite.DatabaseSync,
  kind: "team" | "project" | "goal" | "manual",
  id: string,
) {
  return (
    db.prepare("SELECT 1 FROM workbench_tombstones WHERE kind = ? AND id = ?").get(kind, id) !==
    undefined
  );
}

export function isWorkbenchTaskHidden(db: NodeSqlite.DatabaseSync, taskId: string) {
  if (
    db
      .prepare("SELECT 1 FROM workbench_tombstones WHERE kind IN ('goal', 'manual') AND id = ?")
      .get(taskId)
  )
    return true;
  if (!db.prepare("SELECT 1 FROM workbench_tombstones WHERE kind = 'project' LIMIT 1").get())
    return false;
  const hasTable = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?");
  if (
    hasTable.get("workbench_goals") &&
    db
      .prepare(`SELECT 1 FROM workbench_goals g
    JOIN workbench_tombstones d ON d.kind = 'project' AND d.id = g.project_id
    WHERE g.task_id = ?`)
      .get(taskId)
  )
    return true;
  return Boolean(
    hasTable.get("workflow_store") &&
    db
      .prepare(`SELECT 1 FROM workflow_store t
    JOIN workbench_tombstones d ON d.kind = 'project' AND d.id = json_extract(t.value_json, '$.projectId')
    WHERE t.key = ?`)
      .get(`workbench/task/${taskId}`),
  );
}
