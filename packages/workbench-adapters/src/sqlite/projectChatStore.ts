import type * as NodeSqlite from "node:sqlite";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type {
  ProjectChatCursor,
  ProjectChatPage,
  ProjectChatStore,
} from "../../../workbench-core/src/projects/application/ProjectChat.ts";
import { legacyDeliveryResultId } from "../../../workbench-core/src/projects/domain/ProjectChat.ts";

export function openProjectChatStore(database: NodeSqlite.DatabaseSync): ProjectChatStore {
  database.exec(`
    CREATE TABLE IF NOT EXISTS workbench_project_chat_messages (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, snapshot TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS workbench_project_chat_by_project
      ON workbench_project_chat_messages(project_id);
  `);
  const has = database.prepare("SELECT 1 FROM workbench_project_chat_messages WHERE id = ?");
  const append = database.prepare(
    `INSERT INTO workbench_project_chat_messages VALUES (
      ?, ?, json_set(?, '$.createdAt', COALESCE(?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')))
    ) ON CONFLICT(id) DO NOTHING`,
  );
  return {
    has: (id) => has.get(id) !== undefined,
    append(message, createdAt) {
      append.run(message.id, message.projectId, JSON.stringify(message), createdAt ?? null);
    },
  };
}

export const readProjectChat = Effect.fn("SqliteProjectActivity.readChat")(function* (
  sql: SqlClient.SqlClient,
  projectId: string,
  cursor: ProjectChatCursor,
) {
  const pageRows = 50;
  const pageBytes = 2 * 1024 * 1024;
  const tables =
    yield* sql`SELECT 1 FROM sqlite_schema WHERE name = 'workbench_project_chat_messages'`;
  if (tables.length === 0) return { version: 1 as const, messages: [] };
  const forward = cursor && "after" in cursor;
  const filter = forward
    ? sql`AND rowid > ${cursor.after}`
    : cursor && "before" in cursor
      ? sql`AND rowid < ${cursor.before}`
      : sql``;
  const order = forward ? sql`ASC` : sql`DESC`;
  const rows = yield* sql<{ cursor: number; snapshot: string }>`
    WITH page AS (
      SELECT rowid AS cursor, snapshot FROM workbench_project_chat_messages
      WHERE project_id = ${projectId} ${filter} ORDER BY rowid ${order} LIMIT ${pageRows}
    ), sized AS (
      SELECT *, SUM(length(CAST(snapshot AS BLOB))) OVER (ORDER BY cursor ${order}) AS bytes
      FROM page
    )
    SELECT cursor, snapshot FROM sized WHERE bytes <= ${pageBytes} ORDER BY cursor ASC`;
  const first = rows[0];
  const last = rows.at(-1);
  const older =
    !forward && first
      ? yield* sql`SELECT 1 FROM workbench_project_chat_messages WHERE project_id = ${projectId} AND rowid < ${first.cursor} LIMIT 1`
      : [];
  type Message = ProjectChatPage["messages"][number] & { actorName?: string; composed?: true };
  return {
    version: 1 as const,
    ...(older.length > 0 && first && { before: first.cursor }),
    ...(last && { after: last.cursor }),
    messages: rows.map(({ snapshot }) => {
      const { composed, ...message } = JSON.parse(snapshot) as Message;
      if (!composed && (message.kind === "blocked" || message.kind === "review")) {
        const { actorName: _actorName, ...notice } = message;
        return { ...notice, actorId: "workbench" };
      }
      if (message.kind === "delivery" && !message.resultId) {
        const resultId = legacyDeliveryResultId(message.taskId, message.id);
        if (resultId) return { ...message, resultId };
      }
      return message;
    }),
  };
});
