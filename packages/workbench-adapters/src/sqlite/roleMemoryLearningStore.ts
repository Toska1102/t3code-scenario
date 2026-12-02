import type * as NodeSqlite from "node:sqlite";
import type {
  RoleMemoryLearningJob,
  RoleMemoryLearningSettlement,
  RoleMemorySourceEvent,
} from "../../../workbench-core/src/teams/application/RoleMemoryLearning.ts";
import { openProjectChatStore } from "./projectChatStore.ts";

export function openRoleMemoryLearningStore(database: NodeSqlite.DatabaseSync) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS workbench_role_memory_learning (
      id TEXT PRIMARY KEY, event TEXT NOT NULL,
      attempt INTEGER NOT NULL DEFAULT 1, base_revision INTEGER, turn TEXT,
      done INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS workbench_role_memory_learning_pending
      ON workbench_role_memory_learning(id) WHERE done = 0;
  `);
  const chat = openProjectChatStore(database);
  const insert = database.prepare(`INSERT INTO workbench_role_memory_learning (id, event)
    VALUES (?, ?) ON CONFLICT(id) DO NOTHING`);
  const pending = database.prepare(`SELECT id FROM workbench_role_memory_learning
    WHERE done = 0 ORDER BY id`);
  const load = database.prepare(`SELECT event, attempt, base_revision AS baseRevision
    FROM workbench_role_memory_learning WHERE id = ? AND done = 0`);
  const pin = database.prepare(`UPDATE workbench_role_memory_learning SET base_revision = ?
    WHERE id = ?`);
  const finish = database.prepare(`UPDATE workbench_role_memory_learning
    SET done = 1 WHERE id = ?`);
  const readTurn = database.prepare(`SELECT turn FROM workbench_role_memory_learning WHERE id = ?`);
  const pinTurn = database.prepare(
    `UPDATE workbench_role_memory_learning SET turn = ? WHERE id = ?`,
  );
  const retry = database.prepare(`UPDATE workbench_role_memory_learning
    SET attempt = attempt + 1, turn = NULL WHERE id = ?`);
  return {
    enqueue(event: RoleMemorySourceEvent) {
      insert.run(event.source.id, JSON.stringify(event));
    },
    pending() {
      return (pending.all() as { id: string }[]).map(({ id }) => id);
    },
    load(id: string): RoleMemoryLearningJob | undefined {
      const row = load.get(id) as
        | { event: string; attempt: number; baseRevision: number | null }
        | undefined;
      if (!row) return undefined;
      return {
        ...(JSON.parse(row.event) as RoleMemorySourceEvent),
        attempt: row.attempt,
        baseRevision: row.baseRevision,
      };
    },
    pin(id: string, revision: number) {
      pin.run(revision, id);
    },
    readTurn(id: string) {
      return (readTurn.get(id) as { turn: string | null } | undefined)?.turn;
    },
    pinTurn(id: string, turn: string) {
      pinTurn.run(turn, id);
    },
    finish(job: RoleMemoryLearningJob, settlement: RoleMemoryLearningSettlement) {
      const { id, projectId, taskId, taskKind, stepId, attempt } = job.source;
      if (settlement === "complete") {
        finish.run(id);
        return;
      }
      database.exec("BEGIN IMMEDIATE");
      try {
        chat.append({
          id: `${id}/memory-failed`,
          projectId,
          taskId,
          ...(taskKind && { taskKind }),
          ...(stepId && attempt !== undefined && { step: { id: stepId, attempt } }),
          actorId: "workbench",
          kind: "workbench",
          text: `Could not extract role memory for ${job.roleName}. Workbench retries pending learning when provider settings change or the server restarts.`,
        });
        if (settlement === "retry_new_turn") retry.run(id);
        database.exec("COMMIT");
      } catch (cause) {
        database.exec("ROLLBACK");
        throw cause;
      }
    },
  };
}
