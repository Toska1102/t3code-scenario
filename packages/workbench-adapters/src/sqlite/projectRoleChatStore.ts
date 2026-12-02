import type * as NodeSqlite from "node:sqlite";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  ProjectRoleChatError,
  RoleChatNotFound,
  RoleChatOrganizationChanged,
  RoleChatStorageFailed,
  type RoleChatReceipt,
  type RoleChatStore,
  type RoleQuestion,
} from "../../../workbench-core/src/projects/application/ProjectRoleChat.ts";
import type { ProjectRoleFeedback } from "../../../workbench-core/src/projects/domain/ProjectRoleChat.ts";
import { openProjectChatStore } from "./projectChatStore.ts";
import { openRoleMemoryLearningStore } from "./roleMemoryLearningStore.ts";
import { isWorkbenchHidden } from "./tombstones.ts";

const isRoleChatError = Schema.is(ProjectRoleChatError);

export function openProjectRoleChatStore(
  database: NodeSqlite.DatabaseSync,
  currentContext: (projectId: string) => { teamId: string; revision: number } | undefined,
): RoleChatStore {
  const chat = openProjectChatStore(database);
  const learning = openRoleMemoryLearningStore(database);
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
    "SELECT message_id FROM workbench_project_role_chat WHERE question IS NOT NULL ORDER BY message_id",
  );
  const readQuestion = database.prepare(
    "SELECT question FROM workbench_project_role_chat WHERE message_id = ?",
  );
  // Headless requests cannot resume, so persist the claim before invoking the provider.
  const markStarted = database.prepare(
    "UPDATE workbench_project_role_chat SET question = json_set(question, '$.started', 1) WHERE message_id = ?",
  );
  const history = database.prepare(`
    WITH recent AS (
      SELECT rowid, snapshot FROM workbench_project_chat_messages
      WHERE project_id = ? AND rowid < (SELECT rowid FROM workbench_project_chat_messages WHERE id = ?)
      ORDER BY rowid DESC LIMIT 50
    )
    SELECT json_extract(snapshot, '$.kind') AS kind,
      substr(coalesce(json_extract(snapshot, '$.roleName'), json_extract(snapshot, '$.actorName'), ''), 1, 100) AS name,
      substr(json_extract(snapshot, '$.text'), 1, 1000) AS text
    FROM recent
    WHERE (json_extract(snapshot, '$.taskId') = ? AND json_extract(snapshot, '$.taskKind') IS ?)
       OR (json_extract(snapshot, '$.taskId') IS NULL AND json_extract(snapshot, '$.roleId') = ?)
    ORDER BY rowid DESC LIMIT 8
  `);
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
  const io = <A>(
    operation: keyof RoleChatStore,
    context: { projectId?: string; requestId?: string; messageId?: string },
    read: () => A,
  ) =>
    Effect.try({
      try: read,
      catch: (cause) =>
        isRoleChatError(cause)
          ? cause
          : new RoleChatStorageFailed({
              message: "Could not save or read project chat.",
              operation,
              ...context,
              cause,
            }),
    });
  const transaction = <A>(
    operation: "accept" | "claimQuestion" | "finish",
    context: { projectId?: string; messageId: string },
    write: () => A,
  ) =>
    io(operation, context, () => {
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
    receipt: (projectId, requestId) =>
      io("receipt", { projectId, requestId }, () => receipt(projectId, requestId)),
    accept: (entry) => {
      const { message, question, feedback, learning: event, receipt: saved } = entry;
      const { projectId } = message;
      return transaction("accept", { projectId, messageId: message.id }, () => {
        const previous = receipt(projectId, saved.input.requestId);
        if (previous) return previous;
        const context = currentContext(projectId);
        if (context?.teamId !== entry.teamId || context.revision !== entry.revision) {
          throw new RoleChatOrganizationChanged({
            message: "The project organization changed. Select the role again.",
          });
        }
        const task = saved.input.task;
        if (
          task &&
          isWorkbenchHidden(database, task.taskKind === "manual" ? "manual" : "goal", task.taskId)
        ) {
          throw new RoleChatNotFound({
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
        if (event) learning.enqueue(event);
        return saved;
      });
    },
    pending: io("pending", {}, () =>
      (pending.all() as { message_id: string }[]).map((row) => row.message_id),
    ),
    claimQuestion: (id) =>
      transaction("claimQuestion", { messageId: id }, () => {
        const row = readQuestion.get(id) as { question: string | null } | undefined;
        if (!row?.question) return undefined;
        const { started, ...question } = JSON.parse(row.question) as RoleQuestion & { started?: 1 };
        if (started) return { question, interrupted: true };
        markStarted.run(id);
        const { projectId, taskId, taskKind, roleId } = question.message;
        const preceding = history.all(
          projectId,
          id,
          taskId ?? null,
          taskKind ?? null,
          roleId,
        ) as unknown as NonNullable<RoleQuestion["history"]>;
        return { question: { ...question, history: preceding }, interrupted: false };
      }),
    finish: (id, message) =>
      transaction("finish", { projectId: message.projectId, messageId: id }, () => {
        if (Number(clearQuestion.run(id).changes) > 0) chat.append(message);
      }),
    record: (message) =>
      io("finish", { projectId: message.projectId, messageId: message.id }, () =>
        chat.append(message),
      ),
    feedback: (projectId) =>
      io("feedback", { projectId }, () =>
        (readFeedback.all(projectId) as { feedback: string }[]).map(
          (row) => JSON.parse(row.feedback) as ProjectRoleFeedback,
        ),
      ),
  };
}
