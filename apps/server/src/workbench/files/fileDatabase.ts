// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeCrypto from "node:crypto";
import { WORKBENCH_ADMIN_SESSION_SUBJECTS, WORKBENCH_ENVIRONMENT_ADMIN } from "./fileOwner.ts";

export function writeImmutable(filePath: string, bytes: Uint8Array): void {
  NodeFS.mkdirSync(NodePath.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${NodeCrypto.randomUUID()}.part`;
  try {
    const handle = NodeFS.openSync(temporary, "wx", 0o600);
    try {
      NodeFS.writeFileSync(handle, bytes);
      NodeFS.fsyncSync(handle);
    } finally {
      NodeFS.closeSync(handle);
    }
    try {
      NodeFS.linkSync(temporary, filePath);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
      if (!NodeFS.readFileSync(filePath).equals(Buffer.from(bytes)))
        throw new Error("Immutable file conflict.", { cause: error });
    }
    const directory = NodeFS.openSync(NodePath.dirname(filePath), "r");
    try {
      NodeFS.fsyncSync(directory);
    } finally {
      NodeFS.closeSync(directory);
    }
  } finally {
    NodeFS.rmSync(temporary, { force: true });
  }
}

export function createFileDatabase(storageRoot: string) {
  let database: NodeSqlite.DatabaseSync | undefined;
  function open() {
    if (database) return database;
    NodeFS.mkdirSync(storageRoot, { recursive: true });
    const connection = new NodeSqlite.DatabaseSync(NodePath.join(storageRoot, "files.sqlite"));
    connection.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS materials (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL, owner_id TEXT NOT NULL,
        active INTEGER NOT NULL, ready INTEGER NOT NULL, payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS materials_scope ON materials(project_id, owner_id, active);
      CREATE TABLE IF NOT EXISTS material_replacements (
        previous_id TEXT PRIMARY KEY, material_id TEXT NOT NULL UNIQUE
      );
      CREATE TABLE IF NOT EXISTS material_pins (
        project_id TEXT NOT NULL, task_id TEXT NOT NULL, material_id TEXT NOT NULL,
        PRIMARY KEY (project_id, task_id, material_id)
      );
      CREATE TABLE IF NOT EXISTS deliveries (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL, owner_id TEXT NOT NULL,
        task_id TEXT NOT NULL, attempt_id TEXT NOT NULL, payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS deliveries_task ON deliveries(project_id, task_id);
      BEGIN IMMEDIATE;
      DELETE FROM material_replacements WHERE material_id IN (SELECT id FROM materials WHERE ready = 0);
      DELETE FROM materials WHERE ready = 0;
    `);
    try {
      for (const subject of WORKBENCH_ADMIN_SESSION_SUBJECTS) {
        connection
          .prepare("UPDATE materials SET owner_id = ? WHERE owner_id = ?")
          .run(WORKBENCH_ENVIRONMENT_ADMIN, subject);
        connection
          .prepare("UPDATE deliveries SET owner_id = ? WHERE owner_id = ?")
          .run(WORKBENCH_ENVIRONMENT_ADMIN, subject);
      }
      connection.exec("COMMIT");
    } catch (error) {
      connection.exec("ROLLBACK");
      connection.close();
      throw error;
    }
    database = connection;
    return connection;
  }
  return {
    open,
    transaction<Result>(body: (connection: NodeSqlite.DatabaseSync) => Result): Result {
      const connection = open();
      connection.exec("BEGIN IMMEDIATE");
      try {
        const result = body(connection);
        connection.exec("COMMIT");
        return result;
      } catch (error) {
        connection.exec("ROLLBACK");
        throw error;
      }
    },
    close() {
      database?.close();
      database = undefined;
    },
  };
}
