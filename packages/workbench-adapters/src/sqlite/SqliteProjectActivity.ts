import { ProjectActivityRepository } from "@t3tools/workbench-core";
import { readOnly } from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { readProjectChat } from "./projectChatStore.ts";

const Goal = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  status: Schema.String,
  stepCount: Schema.Number,
  // 1 when the goal carries a team-recoverable blocker.
  teamBlockerPresent: Schema.Number,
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

export const listWithCounts = Effect.fn("SqliteProjectActivity.listWithCounts")(function* <
  P extends { id: string },
>(sql: SqlClient.SqlClient, projects: readonly P[]) {
  if (!projects.length) return [];
  const tables = yield* installedTables(sql);
  const ids = projects.map((project) => project.id);
  const counts = new Map(
    projects.map((project) => [project.id, { taskCount: 0, workflowCount: 0 }]),
  );
  if (tables.has("workbench_goals")) {
    const rows = yield* sql<{
      id: string;
      count: number;
    }>`SELECT project_id AS id, count(*) AS count FROM workbench_goals g WHERE ${sql.in("project_id", ids)}
      AND NOT EXISTS (SELECT 1 FROM workbench_tombstones d WHERE d.kind = 'goal' AND d.id = g.task_id) GROUP BY project_id`;
    for (const row of rows) counts.get(row.id)!.taskCount = row.count;
  }
  if (tables.has("workflow_store")) {
    const rows = yield* sql<{
      id: string;
      count: number;
    }>`SELECT id, count(*) AS count FROM (SELECT json_extract(value_json, '$.projectId') AS id FROM workflow_store t WHERE key GLOB 'workbench/task/*' AND key = 'workbench/task/' || json_extract(value_json, '$.taskId')
      AND NOT EXISTS (SELECT 1 FROM workbench_tombstones d WHERE d.kind = 'manual' AND d.id = json_extract(t.value_json, '$.taskId'))) WHERE ${sql.in("id", ids)} GROUP BY id`;
    for (const row of rows) counts.get(row.id)!.taskCount += row.count;
  }
  if (tables.has("workbench_workflow_drafts")) {
    const rows = yield* sql<{
      id: string;
      count: number;
    }>`SELECT project_id AS id, count(*) AS count FROM workbench_workflow_drafts WHERE ${sql.in("project_id", ids)} GROUP BY project_id`;
    for (const row of rows) counts.get(row.id)!.workflowCount = row.count;
  }
  return projects.map((project) => ({ ...project, ...counts.get(project.id)! }));
});

export const taskCount = Effect.fn("SqliteProjectActivity.taskCount")(function* (
  sql: SqlClient.SqlClient,
) {
  const tables = yield* installedTables(sql);
  const goals = tables.has("workbench_goals")
    ? (yield* sql<{
        count: number;
      }>`SELECT COUNT(*) AS count FROM workbench_goals g JOIN workbench_projects p ON p.id = g.project_id
      WHERE NOT EXISTS (SELECT 1 FROM workbench_tombstones d
        WHERE (d.kind = 'goal' AND d.id = g.task_id) OR (d.kind = 'project' AND d.id = p.id))`)[0]!
        .count
    : 0;
  const tasks = tables.has("workflow_store")
    ? (yield* sql<{
        count: number;
      }>`SELECT COUNT(DISTINCT json_extract(value_json, '$.taskId')) AS count FROM workflow_store t
        JOIN workbench_projects p ON p.id = json_extract(t.value_json, '$.projectId')
        WHERE t.key GLOB 'workbench/task/*'
          AND t.key = 'workbench/task/' || json_extract(t.value_json, '$.taskId')
          AND NOT EXISTS (SELECT 1 FROM workbench_tombstones d
            WHERE (d.kind = 'manual' AND d.id = json_extract(t.value_json, '$.taskId')) OR (d.kind = 'project' AND d.id = p.id))`)[0]!
        .count
    : 0;
  return goals + tasks;
});

export const layer = Layer.effect(
  ProjectActivityRepository.ProjectActivityRepository,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return ProjectActivityRepository.ProjectActivityRepository.of({
      readChat: Effect.fn("SqliteProjectActivity.readChat")(
        (projectId, cursor) => readProjectChat(sql, projectId, cursor),
        readOnly,
        Effect.mapError(
          (cause) =>
            new ProjectActivityRepository.ProjectActivityRepositoryError({
              operation: "readChat",
              cause,
            }),
        ),
      ),
      read: Effect.fn("SqliteProjectActivity.read")(
        function* (projectId) {
          return yield* sql
            .withTransaction(
              Effect.gen(function* () {
                const tables = yield* installedTables(sql);
                const goals = tables.has("workbench_goals")
                  ? yield* sql`
          SELECT task_id AS id, goal AS title, json_extract(snapshot, '$.status') AS status,
                 COALESCE(json_array_length(snapshot, '$.steps'), 0) AS "stepCount",
                 COALESCE(json_extract(snapshot, '$.goalBlocker.runId'), '') != '' AS "teamBlockerPresent"
          FROM workbench_goals g WHERE project_id = ${projectId}
            AND NOT EXISTS (SELECT 1 FROM workbench_tombstones d WHERE d.kind = 'goal' AND d.id = g.task_id)
          ORDER BY task_id`
                  : [];
                const clarifications = tables.has("workbench_goals")
                  ? yield* sql<{
                      id: string;
                      stepId: string;
                      attempt: number;
                    }>`
          SELECT g.task_id AS id, json_extract(je.value, '$.id') AS "stepId",
                 json_extract(je.value, '$.attempt') AS attempt
          FROM workbench_goals g, json_each(g.snapshot, '$.steps') je
          WHERE g.project_id = ${projectId}
            AND json_extract(je.value, '$.status') = 'waiting_input'
            AND NOT EXISTS (SELECT 1 FROM workbench_tombstones d WHERE d.kind = 'goal' AND d.id = g.task_id)
          ORDER BY g.task_id, "stepId"`
                  : [];
                const clarificationsByGoal = new Map<
                  string,
                  { stepId: string; attempt: number }[]
                >();
                for (const row of clarifications)
                  clarificationsByGoal.set(row.id, [
                    ...(clarificationsByGoal.get(row.id) ?? []),
                    { stepId: row.stepId, attempt: row.attempt },
                  ]);
                const tasks = tables.has("workflow_store")
                  ? yield* sql`
          SELECT json_extract(value_json, '$.taskId') AS id, json_extract(value_json, '$.status') AS status,
                 json_extract(value_json, '$.workflowVersionId') AS "workflowVersionId",
                 COALESCE(json_array_length(value_json, '$.snapshot.steps'), 0) AS "stepCount"
          FROM workflow_store t WHERE key GLOB 'workbench/task/*'
            AND key = 'workbench/task/' || json_extract(value_json, '$.taskId')
            AND json_extract(value_json, '$.projectId') = ${projectId}
            AND NOT EXISTS (SELECT 1 FROM workbench_tombstones d WHERE d.kind = 'manual' AND d.id = json_extract(t.value_json, '$.taskId'))
          ORDER BY key`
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
                const goalSources = decodedGoals.map((goal) => ({
                  ...goal,
                  clarifications: clarificationsByGoal.get(goal.id) ?? [],
                  teamBlocked: goal.teamBlockerPresent === 1,
                }));
                const decodedTasks = yield* decodeTasks(tasks);
                const taskIds = [...goalSources, ...decodedTasks].map((task) => task.id);
                // A paused old round withdraws its reviewer todos from the project
                // pending list, matching the reviewer queue read.
                const pausedTaskIds =
                  tables.has("workbench_goals") && taskIds.length > 0
                    ? new Set(
                        (yield* sql<{ id: string }>`
          SELECT task_id AS id FROM workbench_goals WHERE ${sql.in("task_id", taskIds)}
            AND json_type(snapshot, '$.taskReplan') IS NOT NULL`).map((row) => row.id),
                      )
                    : new Set<string>();
                const openReviews =
                  tables.has("workbench_reviews") && taskIds.length > 0
                    ? (yield* sql<{
                        taskId: string;
                        stepId: string;
                        attempt: number;
                        assignedReviewerId: string;
                      }>`
          SELECT task_id AS "taskId", step_id AS "stepId", attempt,
                 json_extract(snapshot, '$.assignedReviewerId') AS "assignedReviewerId"
          FROM workbench_reviews WHERE ${sql.in("task_id", taskIds)}
            AND json_extract(snapshot, '$.status') = 'open'
          ORDER BY task_id, step_id, attempt`).filter((review) => !pausedTaskIds.has(review.taskId))
                    : [];
                return {
                  goals: goalSources,
                  tasks: decodedTasks,
                  workflows: yield* decodeWorkflows([...drafts, ...versions]),
                  openReviews,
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
