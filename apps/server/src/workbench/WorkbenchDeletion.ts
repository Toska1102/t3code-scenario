import { GOAL_EXECUTOR_NAME } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { layerSchema } from "../../../../packages/workbench-adapters/src/sqlite/schema.ts";

export class WorkbenchDeletionError extends Schema.TaggedError<WorkbenchDeletionError>()(
  "WorkbenchDeletionError",
  {
    status: Schema.Literals([404, 409, 503]),
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

type Target =
  | { readonly kind: "team"; readonly id: string }
  | { readonly kind: "project"; readonly id: string }
  | { readonly kind: "goal" | "manual"; readonly id: string; readonly projectId: string };

export class WorkbenchDeletion extends Context.Service<
  WorkbenchDeletion,
  { readonly remove: (target: Target) => Effect.Effect<void, WorkbenchDeletionError> }
>()("t3/workbench/WorkbenchDeletion") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const missing = () =>
    new WorkbenchDeletionError({
      status: 404,
      message: "The Workbench item was not found in this scope.",
    });
  const active = () =>
    new WorkbenchDeletionError({
      status: 409,
      message:
        "The Workbench item still has active or pending execution. Let it settle before deleting it.",
    });
  const hidden = (kind: Target["kind"], id: string) =>
    Effect.map(
      sql`SELECT 1 FROM workbench_tombstones WHERE kind = ${kind} AND id = ${id}`,
      (rows) => rows.length > 0,
    );
  const mark = (kind: Target["kind"], id: string) =>
    sql`INSERT INTO workbench_tombstones (kind, id) VALUES (${kind}, ${id}) ON CONFLICT DO NOTHING`;

  const remove = Effect.fn("WorkbenchDeletion.remove")((target: Target) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const { kind, id } = target;
          if (kind === "team") {
            if (!(yield* sql`SELECT 1 FROM workbench_teams WHERE id = ${id}`).length)
              return yield* missing();
            if (yield* hidden(kind, id)) return;
            yield* mark(kind, id);
            yield* sql`UPDATE workbench_projects SET team_id = NULL WHERE team_id = ${id}`;
            return;
          }

          const projectId = "projectId" in target ? target.projectId : id;
          if (!(yield* sql`SELECT 1 FROM workbench_projects WHERE id = ${projectId}`).length)
            return yield* missing();
          if (yield* hidden("project", projectId)) {
            if (kind === "project") return;
            return yield* missing();
          }

          const tables = new Set(
            (yield* sql<{ name: string }>`SELECT name FROM sqlite_schema
        WHERE type = 'table' AND name IN ('workbench_goals', 'workflow_store', 'workflow_runs')`).map(
              ({ name }) => name,
            ),
          );
          if (kind !== "manual" && tables.has("workbench_goals")) {
            const scope = kind === "goal" ? sql`AND g.task_id = ${id}` : sql``;
            if (kind === "goal") {
              if (
                !(yield* sql`SELECT 1 FROM workbench_goals g WHERE g.project_id = ${projectId} ${scope}`)
                  .length
              )
                return yield* missing();
              if (yield* hidden(kind, id)) return;
            }
            const runPending = tables.has("workflow_runs")
              ? sql`OR EXISTS (
          SELECT 1 FROM workflow_runs r WHERE r.ended_at IS NULL AND r.workflow = ${GOAL_EXECUTOR_NAME}
            AND (r.idempotency_key = 'workbench-goal/' || g.task_id
              OR r.run_id = json_extract(g.snapshot, '$.execution.runId')
              OR r.run_id IN (SELECT value FROM json_each(g.snapshot, '$.runIds'))
              OR r.idempotency_key IN (SELECT key FROM json_each(g.snapshot, '$.runIntents'))
              OR json_extract(r.input_json, '$.taskId') = g.task_id)
        )`
              : sql``;
            const busy =
              yield* sql`SELECT 1 FROM workbench_goals g WHERE g.project_id = ${projectId} ${scope}
          AND NOT EXISTS (SELECT 1 FROM workbench_tombstones d WHERE d.kind = 'goal' AND d.id = g.task_id)
          AND ((COALESCE(json_extract(g.snapshot, '$.status'), '') != 'cancelled' AND (
            COALESCE(json_extract(g.snapshot, '$.status'), '') NOT IN ('completed', 'failed', 'waiting_input', 'draft', 'awaiting_start')
            OR json_extract(g.snapshot, '$.retryDelivery') = 1
            OR EXISTS (SELECT 1 FROM json_each(g.snapshot, '$.messages') AS message
              WHERE COALESCE(json_extract(message.value, '$.handled'), 0) = 0
                AND message.key >= CASE WHEN json_extract(g.snapshot, '$.status') = 'failed'
                  THEN COALESCE(json_extract(g.snapshot, '$.failedRun.messageCount'), 0)
                  ELSE 0 END)
          )) ${runPending}) LIMIT 1`;
            if (busy.length) return yield* active();
          } else if (kind === "goal") return yield* missing();

          if (kind !== "goal" && tables.has("workflow_store")) {
            const scope =
              kind === "manual"
                ? sql`t.key = ${`workbench/task/${id}`} AND json_extract(t.value_json, '$.taskId') = ${id}`
                : sql`t.key GLOB 'workbench/task/*' AND t.key = 'workbench/task/' || json_extract(t.value_json, '$.taskId')`;
            const inProject = sql`${scope} AND json_extract(t.value_json, '$.projectId') = ${projectId}`;
            if (kind === "manual") {
              if (!(yield* sql`SELECT 1 FROM workflow_store t WHERE ${inProject}`).length)
                return yield* missing();
              if (yield* hidden(kind, id)) return;
            }
            const runPending = tables.has("workflow_runs")
              ? sql`OR EXISTS (
          SELECT 1 FROM workflow_runs r WHERE r.ended_at IS NULL AND (
            r.run_id = json_extract(t.value_json, '$.runId') OR (
              r.workflow = json_extract(t.value_json, '$.executorName')
              AND r.idempotency_key = json_extract(t.value_json, '$.dispatchKey')
            )
          )
        )`
              : sql``;
            const busy = yield* sql`SELECT 1 FROM workflow_store t WHERE ${inProject}
          AND NOT EXISTS (SELECT 1 FROM workbench_tombstones d WHERE d.kind = 'manual' AND d.id = json_extract(t.value_json, '$.taskId'))
          AND (COALESCE(json_extract(t.value_json, '$.status'), '') NOT IN ('completed', 'failed')
            OR EXISTS (SELECT 1 FROM workflow_store i WHERE i.key = 'workbench/intent/' || json_extract(t.value_json, '$.dispatchKey'))
            OR EXISTS (SELECT 1 FROM workflow_store p WHERE p.key = 'workbench/manual-root-pending/' || json_extract(t.value_json, '$.taskId'))
            OR EXISTS (SELECT 1 FROM workflow_store c, json_each(c.value_json, '$.entries') AS e
              WHERE c.key = 'workbench/manual-root/' || json_extract(t.value_json, '$.taskId')
                AND json_extract(e.value, '$.reply') IS NULL AND COALESCE(json_extract(e.value, '$.failed'), 0) = 0)
            ${runPending}) LIMIT 1`;
            if (busy.length) return yield* active();
          } else if (kind === "manual") return yield* missing();

          yield* mark(kind, id);
        }),
      )
      .pipe(
        Effect.catchTags({
          SqlError: (cause) =>
            Effect.fail(
              new WorkbenchDeletionError({
                status: 503,
                message: "The Workbench item could not be deleted. Retry the request.",
                cause,
              }),
            ),
        }),
      ),
  );
  return WorkbenchDeletion.of({ remove });
});

export const layer = Layer.effect(WorkbenchDeletion, make).pipe(Layer.provide(layerSchema));
