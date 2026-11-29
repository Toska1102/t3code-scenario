import { expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { Projects } from "@t3tools/workbench-core";
import { SqliteWorkbenchStore } from "@t3tools/workbench-adapters";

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
