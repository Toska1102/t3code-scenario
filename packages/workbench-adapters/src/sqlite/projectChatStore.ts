import type * as NodeSqlite from "node:sqlite";
import type { ProjectChatStore } from "../../../workbench-core/src/projects/application/ProjectChat.ts";
import { isWorkbenchHidden } from "./tombstones.ts";

type Message = NonNullable<ReturnType<ProjectChatStore["read"]>>[number];

export function openProjectChatStore(database: NodeSqlite.DatabaseSync): ProjectChatStore {
  database.exec(`
    CREATE TABLE IF NOT EXISTS workbench_project_chat_messages (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, snapshot TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS workbench_project_chat_by_project
      ON workbench_project_chat_messages(project_id);
  `);
  const read = database.prepare(
    "SELECT snapshot FROM workbench_project_chat_messages WHERE project_id = ? ORDER BY rowid",
  );
  const append = database.prepare(
    `INSERT INTO workbench_project_chat_messages VALUES (
      ?, ?, json_set(?, '$.createdAt', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    ) ON CONFLICT(id) DO NOTHING`,
  );
  return {
    read(projectId) {
      const project = database
        .prepare("SELECT id FROM workbench_projects WHERE id = ?")
        .get(projectId);
      if (!project || isWorkbenchHidden(database, "project", projectId)) return;
      return (read.all(projectId) as { snapshot: string }[]).map(
        (row) => JSON.parse(row.snapshot) as Message,
      );
    },
    append(message) {
      append.run(message.id, message.projectId, JSON.stringify(message));
    },
  };
}
