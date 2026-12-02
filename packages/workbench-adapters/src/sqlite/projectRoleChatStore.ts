import type * as NodeSqlite from "node:sqlite";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  ProjectRoleChatError,
  type RoleChatReceipt,
  type RoleChatStore,
  type RoleQuestion,
} from "../../../workbench-core/src/projects/application/ProjectRoleChat.ts";
import type { ProjectRoleFeedback } from "../../../workbench-core/src/projects/domain/ProjectRoleChat.ts";
import { openProjectChatStore } from "./projectChatStore.ts";
import { isWorkbenchHidden } from "./tombstones.ts";

const isRoleChatError = Schema.is(ProjectRoleChatError);

export function openProjectRoleChatStore(
  database: NodeSqlite.DatabaseSync,
  currentContext: (projectId: string) => { teamId: string; revision: number } | undefined,
): RoleChatStore {
  const chat = openProjectChatStore(database);
  database.exec(`
    CREATE TABLE IF NOT EXISTS workbench_project_role_chat (
      message_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, request_id TEXT NOT NULL,
      receipt TEXT NOT NULL, question TEXT, feedback TEXT,
      UNIQUE (project_id, request_id)
    );
    CREATE INDEX IF NOT EXISTS workbench_project_role_chat_pending
      ON workbench_project_role_chat(message_id) WHERE question IS NOT NULL;
  `);
  const readReceipt = database.prepare(
    "SELECT receipt FROM workbench_project_role_chat WHERE project_id = ? AND request_id = ?",
  );
  const insert = database.prepare(
    "INSERT INTO workbench_project_role_chat VALUES (?, ?, ?, ?, ?, ?)",
  );
  const pending = database.prepare(
    "SELECT message_id FROM workbench_project_role_chat WHERE question IS NOT NULL ORDER BY rowid",
  );
  const readQuestion = database.prepare(
    "SELECT question FROM workbench_project_role_chat WHERE message_id = ?",
  );
  const clearQuestion = database.prepare(
    "UPDATE workbench_project_role_chat SET question = NULL WHERE message_id = ? AND question IS NOT NULL",
  );
  const readFeedback = database.prepare(
    "SELECT feedback FROM workbench_project_role_chat WHERE project_id = ? AND feedback IS NOT NULL ORDER BY rowid",
  );
  const receipt = (projectId: string, requestId: string) => {
    const row = readReceipt.get(projectId, requestId) as { receipt: string } | undefined;
    return row && (JSON.parse(row.receipt) as RoleChatReceipt);
  };
  const io = <A>(read: () => A) =>
    Effect.try({
      try: read,
      catch: (cause) =>
        isRoleChatError(cause)
          ? cause
          : new ProjectRoleChatError({
              code: "storage_failed",
              message: "Could not save or read project chat.",
              cause,
            }),
    });
  const transaction = <A>(write: () => A) =>
    io(() => {
      database.exec("BEGIN IMMEDIATE");
      try {
        const result = write();
        database.exec("COMMIT");
        return result;
      } catch (cause) {
        database.exec("ROLLBACK");
        throw cause;
      }
    });
  return {
    receipt: (projectId, requestId) => io(() => receipt(projectId, requestId)),
    accept: (entry) =>
      transaction(() => {
        const { message, question, feedback, receipt: saved } = entry;
        const { projectId } = message;
        const previous = receipt(projectId, saved.input.requestId);
        if (previous) return previous;
        const context = currentContext(projectId);
        if (context?.teamId !== entry.teamId || context.revision !== entry.revision) {
          throw new ProjectRoleChatError({
            code: "organization_changed",
            message: "The project organization changed. Select the role again.",
          });
        }
        const task = saved.input.task;
        if (
          task &&
          isWorkbenchHidden(database, task.taskKind === "manual" ? "manual" : "goal", task.taskId)
        ) {
          throw new ProjectRoleChatError({
            code: "not_found",
            message: "The task was not found in this project.",
          });
        }
        insert.run(
          message.id,
          projectId,
          saved.input.requestId,
          JSON.stringify(saved),
          question ? JSON.stringify(question) : null,
          feedback ? JSON.stringify(feedback) : null,
        );
        chat.append(message, feedback?.createdAt);
        return saved;
      }),
    pending: io(() => (pending.all() as { message_id: string }[]).map((row) => row.message_id)),
    question: (id) =>
      io(() => {
        const row = readQuestion.get(id) as { question: string | null } | undefined;
        return row?.question ? (JSON.parse(row.question) as RoleQuestion) : undefined;
      }),
    finish: (id, message) =>
      transaction(() => {
        if (Number(clearQuestion.run(id).changes) > 0) chat.append(message);
      }),
    feedback: (projectId) =>
      io(() =>
        (readFeedback.all(projectId) as { feedback: string }[]).map(
          (row) => JSON.parse(row.feedback) as ProjectRoleFeedback,
        ),
      ),
  };
}
