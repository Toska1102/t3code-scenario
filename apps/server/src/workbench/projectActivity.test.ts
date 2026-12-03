import { expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { Projects } from "@t3tools/workbench-core";
import { SqliteWorkbenchStore } from "@t3tools/workbench-adapters";
import * as Deletion from "./WorkbenchDeletion.ts";

const layer = Projects.layer.pipe(
  Layer.provide(SqliteWorkbenchStore.layer),
  Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
  Layer.provide(NodeCrypto.layer),
);

it.effect(
  "public project reads tolerate absent optional owners, discover later startup, and surface installed storage failures",
  () =>
    Effect.gen(function* () {
      const projects = yield* Projects.Projects;
      const sql = yield* SqlClient.SqlClient;
      const project = yield* projects.create({
        requestId: "project-a",
        name: "招聘项目",
        actor: "admin",
        teamId: null,
        workDirectory: null,
      });
      expect(yield* projects.totals).toEqual({ teams: 0, projects: 1, tasks: 0 });
      expect(yield* projects.loadActivity(project.id, "admin")).toEqual({
        tasks: [],
        workflows: [],
      });
      yield* sql`CREATE TABLE workbench_goals(task_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, request_id TEXT NOT NULL, goal TEXT NOT NULL, snapshot TEXT NOT NULL)`;
      yield* sql`INSERT INTO workbench_goals VALUES('goal-a', ${project.id}, 'request-a', '招聘目标', ${JSON.stringify({ status: "planning", steps: [] })})`;
      expect((yield* projects.loadActivity(project.id, "admin")).tasks).toEqual([
        {
          kind: "goal",
          id: "goal-a",
          title: "招聘目标",
          status: "planning",
          statusLabel: "规划中",
          workflow: null,
          plan: null,
          clarifications: [],
          teamBlocked: false,
          pendingReviews: [],
          hasOpenReview: false,
        },
      ]);
      expect((yield* projects.totals).tasks).toBe(1);
      yield* sql`CREATE TABLE workbench_workflow_drafts(id TEXT PRIMARY KEY, project_id TEXT NOT NULL, revision INTEGER NOT NULL, snapshot TEXT NOT NULL)`;
      yield* sql`CREATE TABLE workbench_workflow_versions(workflow_id TEXT NOT NULL, version_number INTEGER NOT NULL, draft_revision INTEGER NOT NULL, version_id TEXT NOT NULL UNIQUE, snapshot TEXT NOT NULL, PRIMARY KEY(workflow_id,version_number))`;
      yield* sql`INSERT INTO workbench_workflow_drafts VALUES('confirmed-flow', ${project.id}, 2, ${JSON.stringify({ status: "confirmed", name: "已确认流程", description: "已保存版本" })})`;
      yield* sql`INSERT INTO workbench_workflow_versions VALUES('confirmed-flow', 1, 1, 'confirmed-flow@1', ${JSON.stringify({ name: "已确认流程", description: "已保存版本" })})`;
      expect((yield* projects.loadActivity(project.id, "admin")).workflows).toEqual([
        {
          id: "confirmed-flow",
          version: "1",
          name: "已确认流程",
          description: "已保存版本",
          state: "confirmed",
        },
      ]);
      yield* sql`UPDATE workbench_goals SET snapshot = 'broken json'`;
      expect((yield* Effect.flip(projects.loadActivity(project.id, "admin")))._tag).toBe(
        "ProjectActivityRepositoryError",
      );
      expect((yield* Effect.flip(projects.loadActivity("other-project", "admin")))._tag).toBe(
        "ProjectNotFoundError",
      );
    }).pipe(Effect.provide(layer)),
);

it.effect("separates exact user clarifications and actionable reviews from team blockers", () =>
  Effect.gen(function* () {
    const projects = yield* Projects.Projects;
    const sql = yield* SqlClient.SqlClient;
    const project = yield* projects.create({
      requestId: "project-todo",
      name: "待办项目",
      actor: "admin",
      teamId: null,
      workDirectory: null,
    });
    yield* sql`CREATE TABLE workbench_goals(task_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, request_id TEXT NOT NULL, goal TEXT NOT NULL, snapshot TEXT NOT NULL)`;
    yield* sql`CREATE TABLE workbench_reviews(task_id TEXT NOT NULL, step_id TEXT NOT NULL, attempt INTEGER NOT NULL, snapshot TEXT NOT NULL, PRIMARY KEY(task_id, step_id, attempt))`;
    // A goal with one clarification waiting on the user (second attempt) and one open review assigned to admin.
    yield* sql`INSERT INTO workbench_goals VALUES('goal-todo', ${project.id}, 'request-todo', '调研目标', ${JSON.stringify(
      {
        status: "running",
        steps: [
          { id: "leaf", status: "waiting_input", attempt: 3 },
          { id: "done", status: "succeeded", attempt: 1 },
        ],
      },
    )})`;
    yield* sql`INSERT INTO workbench_reviews VALUES('goal-todo', 'review-step', 2, ${JSON.stringify(
      {
        status: "open",
        assignedReviewerId: "admin",
      },
    )})`;
    // A second goal blocked on the team (recoverable provider blocker) with no user action.
    yield* sql`INSERT INTO workbench_goals VALUES('goal-blocked', ${project.id}, 'request-blocked', '受阻目标', ${JSON.stringify(
      {
        status: "running",
        steps: [{ id: "leaf", status: "waiting_input", attempt: 1 }],
        goalBlocker: { runId: "run-1", cycle: 1 },
      },
    )})`;
    // A paused old round keeps its review open in the review store but withdraws it here.
    yield* sql`INSERT INTO workbench_goals VALUES('goal-paused', ${project.id}, 'request-paused', '暂停目标', ${JSON.stringify(
      {
        status: "replanning",
        taskReplan: {
          replanId: "replan-1",
          requestId: "change-1",
          text: "换顺序",
          revisions: 1,
          acceptedAt: "2024-01-01T00:00:00.000Z",
          pausedFrom: "running",
          pause: "paused",
        },
        steps: [{ id: "leaf", status: "running", attempt: 1 }],
      },
    )})`;
    yield* sql`INSERT INTO workbench_reviews VALUES('goal-paused', 'paused-review', 1, ${JSON.stringify(
      {
        status: "open",
        assignedReviewerId: "admin",
      },
    )})`;
    const tasks = (yield* projects.loadActivity(project.id, "admin")).tasks;
    const todo = tasks.find((task) => task.id === "goal-todo")!;
    const blocked = tasks.find((task) => task.id === "goal-blocked")!;
    const paused = tasks.find((task) => task.id === "goal-paused")!;
    // The exact attempt of the waiting step is carried so todos deep-link precisely.
    expect(todo.clarifications).toEqual([{ stepId: "leaf", attempt: 3 }]);
    expect(todo.teamBlocked).toBe(false);
    expect(todo.pendingReviews).toEqual([{ stepId: "review-step", attempt: 2 }]);
    // A team-recoverable blocker and a genuine user clarification can coexist on one task.
    expect(blocked.clarifications).toEqual([{ stepId: "leaf", attempt: 1 }]);
    expect(blocked.teamBlocked).toBe(true);
    // The paused round's open review is withdrawn from the project pending list.
    expect(paused.pendingReviews).toEqual([]);
    expect(paused.hasOpenReview).toBe(false);
  }).pipe(Effect.provide(layer)),
);

it.effect("deletion refuses recoverable task writes and retains settled history", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const remove = (yield* Deletion.WorkbenchDeletion).remove;
    yield* sql`INSERT INTO workbench_projects VALUES ('p', 'p', NULL, 'P', '/workspace', '', '', 'owner', 'owner')`;
    yield* sql`CREATE TABLE workbench_goals(task_id TEXT PRIMARY KEY, project_id TEXT, snapshot TEXT)`;
    yield* sql`CREATE TABLE workflow_store(key TEXT PRIMARY KEY, value_json TEXT)`;
    yield* sql`CREATE TABLE workflow_runs(run_id TEXT PRIMARY KEY, workflow TEXT, idempotency_key TEXT, ended_at TEXT, input_json TEXT)`;
    yield* sql`INSERT INTO workbench_goals VALUES ('g', 'p', '{"status":"completed","messages":[{"handled":false}]}')`;
    yield* sql`INSERT INTO workflow_store VALUES ('workbench/task/m', '{"taskId":"m","projectId":"p","status":"completed","dispatchKey":"dispatch-m","executorName":"manual-executor"}')`;
    yield* sql`INSERT INTO workflow_store VALUES ('workbench/manual-root/m', '{"entries":[{"requestId":"legacy-reply"}]}')`;
    yield* sql`INSERT INTO workflow_runs VALUES ('existing-run', 'manual-executor', 'dispatch-m', NULL, NULL)`;
    const goal = { kind: "goal", id: "g", projectId: "p" } as const;
    const manual = { kind: "manual", id: "m", projectId: "p" } as const;
    const project = { kind: "project", id: "p" } as const;
    for (const scope of [goal, manual, project]) {
      expect((yield* Effect.flip(remove(scope))).status).toBe(409);
    }

    yield* sql`UPDATE workbench_goals SET snapshot = '{"status":"completed","messages":[{"handled":true}]}'`;
    yield* remove(goal);
    yield* sql`UPDATE workflow_store SET value_json = '{"entries":[{"requestId":"legacy-reply","reply":"done"}]}' WHERE key = 'workbench/manual-root/m'`;
    expect((yield* Effect.flip(remove(manual))).status).toBe(409);
    expect((yield* Effect.flip(remove(project))).status).toBe(409);
    yield* sql`UPDATE workflow_runs SET ended_at = 'settled'`;
    yield* remove(manual);
    yield* remove(project);
    expect(yield* sql`SELECT kind, id FROM workbench_tombstones ORDER BY kind`).toEqual([
      { kind: "goal", id: "g" },
      { kind: "manual", id: "m" },
      { kind: "project", id: "p" },
    ]);
    expect((yield* sql`SELECT * FROM workbench_goals`).length).toBe(1);
    expect((yield* sql`SELECT * FROM workflow_store`).length).toBe(2);
    expect((yield* sql`SELECT * FROM workflow_runs`).length).toBe(1);
    expect(yield* sql`SELECT work_directory, created_by FROM workbench_projects`).toEqual([
      { work_directory: "/workspace", created_by: "owner" },
    ]);
  }).pipe(Effect.provide(Layer.merge(layer, Deletion.layer.pipe(Layer.provide(layer))))),
);
