import { ProjectActivityRepository } from "@t3tools/workbench-core";
import { readOnly } from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const Goal = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  status: Schema.String,
  stepCount: Schema.Number,
});
const Task = Schema.Struct({
  id: Schema.String,
  status: Schema.String,
  workflowVersionId: Schema.String,
  stepCount: Schema.Number,
});
const Workflow = Schema.Struct({
  id: Schema.String,
  version: Schema.String,
  versionId: Schema.NullOr(Schema.String),
  name: Schema.String,
  description: Schema.String,
  state: Schema.Literals(["draft", "confirmed"]),
});
const decodeGoals = Schema.decodeUnknownEffect(Schema.Array(Goal));
const decodeTasks = Schema.decodeUnknownEffect(Schema.Array(Task));
const decodeWorkflows = Schema.decodeUnknownEffect(Schema.Array(Workflow));

const installedTables = Effect.fn("SqliteProjectActivity.installedTables")(function* (
  sql: SqlClient.SqlClient,
) {
  const tables = yield* sql<{ name: string }>`SELECT name FROM sqlite_master WHERE type = 'table'`;
  return new Set(tables.map((table) => table.name));
});

export const taskCount = Effect.fn("SqliteProjectActivity.taskCount")(function* (
  sql: SqlClient.SqlClient,
) {
  const tables = yield* installedTables(sql);
  const goals = tables.has("workbench_goals")
    ? (yield* sql<{
        count: number;
      }>`SELECT COUNT(*) AS count FROM workbench_goals g JOIN workbench_projects p ON p.id = g.project_id`)[0]!
        .count
    : 0;
  const tasks = tables.has("workflow_store")
    ? (yield* sql<{
        count: number;
      }>`SELECT COUNT(DISTINCT json_extract(value_json, '$.taskId')) AS count FROM workflow_store t
        JOIN workbench_projects p ON p.id = json_extract(t.value_json, '$.projectId')
        WHERE t.key GLOB 'workbench/task/*'
          AND t.key = 'workbench/task/' || json_extract(t.value_json, '$.taskId')`)[0]!.count
    : 0;
  return goals + tasks;
});

export const layer = Layer.effect(
  ProjectActivityRepository.ProjectActivityRepository,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return ProjectActivityRepository.ProjectActivityRepository.of({
      read: Effect.fn("SqliteProjectActivity.read")(
        function* (projectId, actor) {
          return yield* sql
            .withTransaction(
              Effect.gen(function* () {
                const tables = yield* installedTables(sql);
                const goals = tables.has("workbench_goals")
                  ? yield* sql`
          SELECT task_id AS id, goal AS title, json_extract(snapshot, '$.status') AS status,
                 COALESCE(json_array_length(snapshot, '$.steps'), 0) AS "stepCount"
          FROM workbench_goals WHERE project_id = ${projectId} ORDER BY task_id`
                  : [];
                const tasks = tables.has("workflow_store")
                  ? yield* sql`
          SELECT json_extract(value_json, '$.taskId') AS id, json_extract(value_json, '$.status') AS status,
                 json_extract(value_json, '$.workflowVersionId') AS "workflowVersionId",
                 COALESCE(json_array_length(value_json, '$.snapshot.steps'), 0) AS "stepCount"
          FROM workflow_store WHERE key GLOB 'workbench/task/*'
            AND key = 'workbench/task/' || json_extract(value_json, '$.taskId')
            AND json_extract(value_json, '$.projectId') = ${projectId} ORDER BY key`
                  : [];
                const drafts = tables.has("workbench_workflow_drafts")
                  ? yield* sql`
          SELECT id, 'draft' AS version, NULL AS "versionId", 'draft' AS state,
                 json_extract(snapshot, '$.name') AS name, json_extract(snapshot, '$.description') AS description
          FROM workbench_workflow_drafts WHERE project_id = ${projectId}
            AND json_extract(snapshot, '$.status') = 'draft' ORDER BY id`
                  : [];
                const versions =
                  tables.has("workbench_workflow_drafts") &&
                  tables.has("workbench_workflow_versions")
                    ? yield* sql`
          SELECT v.workflow_id AS id, CAST(v.version_number AS TEXT) AS version, v.version_id AS "versionId", 'confirmed' AS state,
                 json_extract(v.snapshot, '$.name') AS name, json_extract(v.snapshot, '$.description') AS description
          FROM workbench_workflow_versions v JOIN workbench_workflow_drafts d ON d.id = v.workflow_id
          WHERE d.project_id = ${projectId} ORDER BY v.workflow_id, v.version_number`
                    : [];
                const decodedGoals = yield* decodeGoals(goals);
                const decodedTasks = yield* decodeTasks(tasks);
                const taskIds = [...decodedGoals, ...decodedTasks].map((task) => task.id);
                const reviews =
                  tables.has("workbench_reviews") && taskIds.length > 0
                    ? yield* sql<{ task_id: string }>`
          SELECT DISTINCT task_id FROM workbench_reviews WHERE ${sql.in("task_id", taskIds)}
            AND json_extract(snapshot, '$.status') = 'open'
            AND json_extract(snapshot, '$.assignedReviewerId') = ${actor}`
                    : [];
                return {
                  goals: decodedGoals,
                  tasks: decodedTasks,
                  workflows: yield* decodeWorkflows([...drafts, ...versions]),
                  pendingReviewTaskIds: new Set(reviews.map((review) => review.task_id)),
                };
              }),
            )
            .pipe(readOnly);
        },
        Effect.mapError(
          (cause) =>
            new ProjectActivityRepository.ProjectActivityRepositoryError({
              operation: "read",
              cause,
            }),
        ),
      ),
    });
  }),
);
