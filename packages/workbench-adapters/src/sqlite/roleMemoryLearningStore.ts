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
  const load = database.prepare(`SELECT event, base_revision AS baseRevision
    FROM workbench_role_memory_learning WHERE id = ? AND done = 0`);
  const pin = database.prepare(`UPDATE workbench_role_memory_learning SET base_revision = ?
    WHERE id = ?`);
  const finish = database.prepare(`UPDATE workbench_role_memory_learning
    SET done = 1 WHERE id = ?`);
  // The legacy turn column now holds the structured extraction receipt.
  const readExtraction = database.prepare(
    `SELECT turn FROM workbench_role_memory_learning WHERE id = ?`,
  );
  const pinExtraction = database.prepare(
    `UPDATE workbench_role_memory_learning SET turn = ? WHERE id = ?`,
  );
  return {
    enqueue(event: RoleMemorySourceEvent) {
      insert.run(event.source.id, JSON.stringify(event));
    },
    pending() {
      return (pending.all() as { id: string }[]).map(({ id }) => id);
    },
    load(id: string): RoleMemoryLearningJob | undefined {
      const row = load.get(id) as { event: string; baseRevision: number | null } | undefined;
      if (!row) return undefined;
      return {
        ...(JSON.parse(row.event) as RoleMemorySourceEvent),
        baseRevision: row.baseRevision,
      };
    },
    pin(id: string, revision: number) {
      pin.run(revision, id);
    },
    readExtraction(id: string) {
      return (readExtraction.get(id) as { turn: string | null } | undefined)?.turn;
    },
    pinExtraction(id: string, output: string) {
      pinExtraction.run(output, id);
    },
    finish(job: RoleMemoryLearningJob, settlement: RoleMemoryLearningSettlement) {
      const { id, projectId, taskId, taskKind, stepId, attempt } = job.source;
      if (settlement === "complete") {
        finish.run(id);
        return;
      }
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
    },
  };
}
