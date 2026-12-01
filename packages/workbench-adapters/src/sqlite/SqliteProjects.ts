import { readOnly } from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

import { ProjectRepository, type Project } from "@t3tools/workbench-core";
import { listWithCounts, taskCount } from "./SqliteProjectActivity.ts";

const ProjectRow = Schema.Struct({
  id: Schema.String,
  teamId: Schema.NullOr(Schema.String),
  name: Schema.String,
  workDirectory: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String,
  createdBy: Schema.String,
  updatedBy: Schema.String,
});

const COLUMNS = `
  id,
  team_id AS "teamId",
  name,
  work_directory AS "workDirectory",
  created_at AS "createdAt",
  updated_at AS "updatedAt",
  created_by AS "createdBy",
  updated_by AS "updatedBy"
`;

const toRepositoryError = (operation: string) => (cause: unknown) =>
  new ProjectRepository.ProjectRepositoryError({ operation, cause });

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = sql.literal(COLUMNS);
  const visible = sql`NOT EXISTS (SELECT 1 FROM workbench_tombstones d WHERE d.kind = 'project' AND d.id = workbench_projects.id)`;
  const teamVisible = (teamId: string | null) =>
    sql`NOT EXISTS (SELECT 1 FROM workbench_tombstones d WHERE d.kind = 'team' AND d.id = ${teamId})`;

  const listRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectRow,
    execute: () =>
      sql`SELECT ${columns} FROM workbench_projects WHERE ${visible} ORDER BY created_at, id`,
  });
  const listByTeamRows = SqlSchema.findAll({
    Request: Schema.Struct({ teamId: Schema.NullOr(Schema.String) }),
    Result: ProjectRow,
    execute: ({ teamId }) =>
      teamId === null
        ? sql`SELECT ${columns} FROM workbench_projects WHERE team_id IS NULL AND ${visible} ORDER BY created_at, id`
        : sql`SELECT ${columns} FROM workbench_projects WHERE team_id = ${teamId} AND ${visible} ORDER BY created_at, id`,
  });
  const byIdRows = SqlSchema.findAll({
    Request: Schema.Struct({ id: Schema.String }),
    Result: ProjectRow,
    execute: ({ id }) =>
      sql`SELECT ${columns} FROM workbench_projects WHERE id = ${id} AND ${visible}`,
  });
  const byRequestIdRows = SqlSchema.findAll({
    Request: Schema.Struct({ requestId: Schema.String }),
    Result: ProjectRow,
    execute: ({ requestId }) =>
      sql`SELECT ${columns} FROM workbench_projects WHERE request_id = ${requestId} AND ${visible}`,
  });
  const insertRows = SqlSchema.findAll({
    Request: Schema.Struct({
      requestId: Schema.String,
      id: Schema.String,
      teamId: Schema.NullOr(Schema.String),
      name: Schema.String,
      workDirectory: Schema.NullOr(Schema.String),
      createdAt: Schema.String,
      updatedAt: Schema.String,
      createdBy: Schema.String,
      updatedBy: Schema.String,
    }),
    Result: ProjectRow,
    execute: (row) => sql`
      INSERT INTO workbench_projects (
        id, request_id, team_id, name, work_directory,
        created_at, updated_at, created_by, updated_by
      )
      SELECT ${row.id}, ${row.requestId}, ${row.teamId}, ${row.name}, ${row.workDirectory},
             ${row.createdAt}, ${row.updatedAt}, ${row.createdBy}, ${row.updatedBy}
      WHERE ${teamVisible(row.teamId)}
      ON CONFLICT (request_id) DO NOTHING
      RETURNING ${columns}
    `,
  });
  const updateRows = SqlSchema.findAll({
    Request: ProjectRow,
    Result: ProjectRow,
    execute: (row) => sql`
      UPDATE workbench_projects
      SET team_id = ${row.teamId},
          name = ${row.name},
          work_directory = ${row.workDirectory},
          updated_at = ${row.updatedAt},
          updated_by = ${row.updatedBy}
      WHERE id = ${row.id} AND ${visible} AND ${teamVisible(row.teamId)}
      RETURNING ${columns}
    `,
  });

  const findById: ProjectRepository.ProjectRepository["Service"]["findById"] = Effect.fn(
    "SqliteProjects.findById",
  )(
    function* (id) {
      const rows = yield* byIdRows({ id }).pipe(readOnly);
      return Option.getOrUndefined(Option.fromIterable(rows)) ?? null;
    },
    Effect.mapError(toRepositoryError("SqliteProjects.findById")),
  );

  return ProjectRepository.ProjectRepository.of({
    totals: sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<Omit<ProjectRepository.WorkbenchTotals, "tasks">>`
        SELECT (SELECT COUNT(*) FROM workbench_teams t WHERE NOT EXISTS (
                 SELECT 1 FROM workbench_tombstones d WHERE d.kind = 'team' AND d.id = t.id
               )) AS teams,
               (SELECT COUNT(*) FROM workbench_projects WHERE ${visible}) AS projects
      `;
          return { ...rows[0]!, tasks: yield* taskCount(sql) };
        }),
      )
      .pipe(readOnly, Effect.mapError(toRepositoryError("totals"))),
    list: Effect.fn("SqliteProjects.list")(
      function* () {
        return yield* listRows(undefined).pipe(
          Effect.flatMap((rows) => listWithCounts(sql, rows)),
          sql.withTransaction,
          readOnly,
        );
      },
      Effect.mapError(toRepositoryError("SqliteProjects.list")),
    ),
    listByTeam: Effect.fn("SqliteProjects.listByTeam")(
      function* (teamId) {
        return yield* listByTeamRows({ teamId }).pipe(
          Effect.flatMap((rows) => listWithCounts(sql, rows)),
          sql.withTransaction,
          readOnly,
        );
      },
      Effect.mapError(toRepositoryError("SqliteProjects.listByTeam")),
    ),
    findById,
    insert: Effect.fn("SqliteProjects.insert")(
      function* (project: Project, requestId: string) {
        const inserted = yield* insertRows({ requestId, ...project });
        const stored = Option.fromIterable(inserted);
        if (Option.isSome(stored)) return stored.value;
        const existing = yield* byRequestIdRows({ requestId });
        return Option.getOrUndefined(Option.fromIterable(existing)) ?? null;
      },
      Effect.mapError(toRepositoryError("SqliteProjects.insert")),
    ),
    updateIdentity: Effect.fn("SqliteProjects.updateIdentity")(
      function* (id, identity) {
        const current = yield* findById(id);
        if (current === null) return null;
        const updated = yield* updateRows({
          ...current,
          ...identity,
          id,
        });
        return Option.getOrUndefined(Option.fromIterable(updated)) ?? null;
      },
      Effect.mapError(toRepositoryError("SqliteProjects.updateIdentity")),
    ),
  });
});

export const layer = Layer.effect(ProjectRepository.ProjectRepository, make);
