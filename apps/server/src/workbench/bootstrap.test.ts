import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentHttpApi } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as SqlClient from "effect/sql/SqlClient";
import { layerSchema } from "@t3tools/workbench-adapters/sqlite/schema";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as AuthHttp from "../auth/http.ts";
import * as Workbench from "./bootstrap.ts";
import { goalLayer } from "./deletionRoutes.ts";
import { WorkbenchGoals } from "./WorkbenchGoals.ts";
import * as WorkbenchFiles from "./files/bootstrap.ts";

const DEV_TOKEN = "workbench-api-test-dev-token";
class AuthTestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.auth) {}

const layerConfig = Layer.effect(
  ServerConfig.ServerConfig,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    return {
      ...config,
      mode: "web",
      devUrl: new URL("http://127.0.0.1:5173"),
      devAuthToken: Redacted.make(DEV_TOKEN),
    } satisfies ServerConfig.ServerConfig["Service"];
  }),
).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-workbench-test-" })));

const layerEnvironmentAuth = EnvironmentAuth.layer.pipe(
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ServerEnvironment.layerIdentity),
  Layer.provide(layerConfig),
);

const layerRoutes = Layer.mergeAll(
  HttpApiBuilder.layer(AuthTestApi).pipe(
    Layer.provide(AuthHttp.layer),
    Layer.provide(AuthHttp.layerAuthenticatedAuth),
  ),
  Workbench.layer,
  WorkbenchFiles.layer,
  goalLayer.pipe(HttpRouter.provideRequest(Layer.mock(WorkbenchGoals)({}))),
).pipe(
  Layer.provideMerge(layerEnvironmentAuth),
  Layer.provide(SqlitePersistence.layerMemory),
  HttpRouter.provideRequest(
    ServerSecretStore.layer.pipe(
      Layer.provideMerge(NodeCrypto.layer),
      Layer.provide(layerConfig),
      Layer.provide(NodeServices.layer),
    ),
  ),
  Layer.provide(layerConfig),
  Layer.provide(HttpPlatform.layer.pipe(Layer.provideMerge(Etag.layerWeak))),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

interface Reply {
  readonly status: number;
  readonly body: unknown;
}

interface Input {
  readonly method: string;
  readonly path: string;
  readonly body?: unknown;
  readonly file?: { readonly name: string; readonly content: string };
}

/** Each caller is one signed-in identity, or none, talking to the workbench API. */
interface Callers {
  /** The reusable dev token, whose session holds every administrative scope. */
  readonly admin: (input: Input) => Effect.Effect<Reply>;
  /** No credential at all. */
  readonly anonymous: (input: Input) => Effect.Effect<Reply>;
  /** A session that is signed in but was granted only `orchestration:read`. */
  readonly reader: (input: Input) => Effect.Effect<Reply>;
}

const send =
  (handler: (request: Request) => Promise<Response>, cookie?: string) =>
  ({ method, path, body, file }: Input): Effect.Effect<Reply> =>
    Effect.promise(async () => {
      const response = await handler(
        new Request(`http://127.0.0.1${path}`, {
          method,
          headers: {
            ...(body === undefined ? {} : { "content-type": "application/json" }),
            ...(file === undefined
              ? {}
              : {
                  "content-type": "text/plain",
                  "x-workbench-filename": encodeURIComponent(file.name),
                  "idempotency-key": "normal-route-upload",
                }),
            ...(cookie ? { cookie } : {}),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          ...(file === undefined ? {} : { body: file.content }),
        }),
      );
      return {
        status: response.status,
        body: response.headers.get("content-type")?.includes("json")
          ? await response.json()
          : await response.text(),
      };
    });

const signIn = (handler: (request: Request) => Promise<Response>, credential: string) =>
  Effect.promise(async () => {
    const response = await handler(
      new Request("http://127.0.0.1/api/auth/browser-session", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ credential }),
      }),
    );
    expect(response.status).toBe(200);
    return (response.headers.getSetCookie()[0] ?? "").split(";", 1)[0];
  });

/** Runs `test` against one workbench behind the real auth routes and an in-memory database. */
const withCallers = <A>(
  test: (callers: Callers) => Generator<Effect.Effect<Reply>, A>,
  fixture?: Layer.Layer<never>,
) =>
  Effect.gen(function* () {
    const { handler } = yield* Effect.acquireRelease(
      Effect.sync(() =>
        HttpRouter.toWebHandler(fixture ? Layer.merge(layerRoutes, fixture) : layerRoutes, {
          disableLogger: false,
        }),
      ),
      (app) => Effect.promise(app.dispose),
    );
    const admin = yield* signIn(handler, DEV_TOKEN);
    const pairing = yield* send(
      handler,
      admin,
    )({
      method: "POST",
      path: "/api/auth/pairing-token",
      body: { scopes: ["orchestration:read"] },
    });
    const reader = yield* signIn(handler, (pairing.body as { credential: string }).credential);
    return yield* test({
      admin: send(handler, admin),
      anonymous: send(handler),
      reader: send(handler, reader),
    });
  });

const teamInput = {
  requestId: "request-team-1",
  name: "HR 团队",
  description: "负责组织发展与人力资源运营",
};

it.effect("an authenticated admin creates a team that a later request lists", () =>
  withCallers(function* (callers) {
    expect(
      (yield* callers.anonymous({ method: "POST", path: "/api/workbench/teams", body: teamInput }))
        .status,
    ).toBe(401);
    expect(
      (yield* callers.reader({ method: "POST", path: "/api/workbench/teams", body: teamInput }))
        .status,
    ).toBe(403);

    const created = yield* callers.admin({
      method: "POST",
      path: "/api/workbench/teams",
      body: teamInput,
    });
    expect(created.status).toBe(201);
    const teamId = (created.body as { id: string }).id;

    const listed = yield* callers.admin({ method: "GET", path: "/api/workbench/teams" });
    expect(listed.body).toEqual({
      teams: [{ id: teamId, name: "HR 团队", description: "负责组织发展与人力资源运营" }],
    });

    const summary = yield* callers.admin({ method: "GET", path: "/api/workbench/summary" });
    expect(summary.status).toBe(200);
    expect(summary.body).toEqual({ teams: 1, projects: 0, tasks: 0 });
  }),
);

const projectInput = {
  requestId: "request-project-1",
  name: "  招聘运营  ",
  teamId: "missing-by-default",
};

it.effect(
  "project activity requires an admin and an existing project, including before optional stores start",
  () =>
    withCallers(function* (callers) {
      const project = yield* callers.admin({
        method: "POST",
        path: "/api/workbench/projects",
        body: { requestId: "activity-project", name: "Activity" },
      });
      const path = `/api/workbench/projects/${(project.body as { id: string }).id}/activity`;
      expect((yield* callers.anonymous({ method: "GET", path })).status).toBe(401);
      expect((yield* callers.reader({ method: "GET", path })).status).toBe(403);
      const activity = yield* callers.admin({ method: "GET", path });
      expect(activity).toEqual({ status: 200, body: { tasks: [], workflows: [] } });
      expect(
        (yield* callers.admin({ method: "GET", path: "/api/workbench/projects/missing/activity" }))
          .status,
      ).toBe(404);
    }),
);

const activityFixture = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const session = yield* auth.authenticateHttpRequest(
      HttpServerRequest.fromWeb(
        new Request("http://127.0.0.1/api/workbench/projects", {
          headers: { authorization: `Bearer ${DEV_TOKEN}` },
        }),
      ),
    );
    const reviewerId = yield* auth.workbenchReviewerId(session);
    for (const id of ["activity-a", "activity-b"]) {
      yield* sql`INSERT INTO workbench_projects(id,request_id,name,created_at,updated_at,created_by,updated_by)
      VALUES (${id}, ${id}, ${id}, '2026-11-29', '2026-11-29', 'fixture', 'fixture')`;
    }
    yield* sql`CREATE TABLE workbench_goals(task_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, request_id TEXT NOT NULL, goal TEXT NOT NULL, snapshot TEXT NOT NULL, UNIQUE(project_id,request_id))`;
    yield* sql`CREATE TABLE workbench_workflow_drafts(id TEXT PRIMARY KEY, project_id TEXT NOT NULL, revision INTEGER NOT NULL, snapshot TEXT NOT NULL)`;
    yield* sql`CREATE TABLE workbench_workflow_versions(workflow_id TEXT NOT NULL, version_number INTEGER NOT NULL, draft_revision INTEGER NOT NULL, version_id TEXT NOT NULL UNIQUE, snapshot TEXT NOT NULL, PRIMARY KEY(workflow_id,version_number))`;
    yield* sql`CREATE TABLE workbench_reviews(task_id TEXT, step_id TEXT, attempt INTEGER, snapshot TEXT, PRIMARY KEY(task_id,step_id,attempt))`;
    for (const [projectId, id] of [
      ["activity-a", "goal-a"],
      ["activity-b", "goal-b"],
    ]) {
      yield* sql`INSERT INTO workbench_goals VALUES(${id},${projectId},${id},'制定招聘计划',${JSON.stringify({ taskId: id, projectId, status: "completed", steps: [{ id: "step-a" }] })})`;
      yield* sql`INSERT INTO workbench_workflow_drafts VALUES(${projectId},${projectId},3,${JSON.stringify({ status: "draft", name: `${projectId} editable`, description: "Editable draft" })})`;
      for (const version of [1, 2]) {
        yield* sql`INSERT INTO workbench_workflow_versions VALUES(${projectId},${version},${version},${`${projectId}@${version}`},${JSON.stringify({ name: `${projectId} v${version}`, description: "Pinned version" })})`;
      }
    }
    for (const [id, projectId, workflowVersionId] of [
      ["manual-old", "activity-a", "activity-a@1"],
      ["manual-new", "activity-a", "activity-a@2"],
      ["manual-foreign", "activity-a", "activity-b@1"],
      ["manual-b", "activity-b", "activity-b@1"],
    ]) {
      const value = JSON.stringify({
        taskId: id,
        projectId,
        workflowVersionId,
        status: "completed",
        snapshot: { steps: [{ title: "执行" }] },
      });
      yield* sql`INSERT INTO workflow_store VALUES(${"workbench/task/" + id},${value},'2026-11-29')`;
      yield* sql`INSERT INTO workflow_store VALUES(${"workbench/task-by-key/" + id},${value},'2026-11-29')`;
    }
    for (const [taskId, stepId, status, assignedReviewerId] of [
      ["manual-old", "review-1", "open", reviewerId],
      ["manual-old", "review-2", "open", reviewerId],
      ["manual-new", "review-3", "open", "someone-else"],
      ["goal-a", "review-4", "invalidated", reviewerId],
      ["goal-b", "review-5", "open", reviewerId],
    ]) {
      yield* sql`INSERT INTO workbench_reviews VALUES(${taskId},${stepId},1,${JSON.stringify({ status, assignedReviewerId })})`;
    }
  }).pipe(Effect.orDie),
).pipe(
  Layer.provide(layerEnvironmentAuth),
  Layer.provide(layerSchema),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  Layer.orDie,
);

it.effect(
  "activity merges durable goals and manual tasks, pins exact project versions and ignores forged review actors",
  () =>
    withCallers(function* (callers) {
      const activity = yield* callers.admin({
        method: "GET",
        path: "/api/workbench/projects/activity-a/activity?actor=someone-else",
      });
      expect(activity.status).toBe(200);
      const body =
        activity.body as import("@t3tools/workbench-contracts/projectActivity").ProjectActivity;
      expect(body.tasks.map((task) => task.id)).toEqual([
        "goal-a",
        "manual-foreign",
        "manual-new",
        "manual-old",
      ]);
      const listing = yield* callers.admin({ method: "GET", path: "/api/workbench/projects" });
      expect(listing.body).toMatchObject({
        projects: [
          { id: "activity-a", taskCount: 4, workflowCount: 1 },
          { id: "activity-b", taskCount: 2, workflowCount: 1 },
        ],
      });
      expect(body.tasks[0]).toMatchObject({
        kind: "goal",
        title: "制定招聘计划",
        workflow: null,
        plan: { stepCount: 1 },
        pendingReviews: [],
        hasOpenReview: false,
      });
      expect(body.tasks.flatMap((task) => task.pendingReviews)).toEqual([
        { stepId: "review-1", attempt: 1 },
        { stepId: "review-2", attempt: 1 },
      ]);
      expect(body.tasks.find((task) => task.id === "manual-new")).toMatchObject({
        pendingReviews: [],
        hasOpenReview: true,
      });
      expect(body.tasks.find((task) => task.id === "manual-foreign")?.workflow).toBeNull();
      expect(body.tasks.find((task) => task.id === "manual-old")?.workflow).toEqual({
        id: "activity-a",
        version: "1",
        name: "activity-a v1",
      });
      expect(body.tasks.find((task) => task.id === "manual-new")?.workflow?.version).toBe("2");
      expect(
        body.workflows.map((workflow) => [workflow.id, workflow.version, workflow.state]),
      ).toEqual([
        ["activity-a", "draft", "draft"],
        ["activity-a", "1", "confirmed"],
        ["activity-a", "2", "confirmed"],
      ]);
      const returned = yield* callers.admin({
        method: "GET",
        path: "/api/workbench/projects/activity-a/activity",
      });
      expect(returned.body).toEqual(body);
      const summary = yield* callers.admin({ method: "GET", path: "/api/workbench/summary" });
      expect(summary.body).toEqual({ teams: 0, projects: 2, tasks: 6 });
    }, activityFixture),
);

it.effect(
  "deleting a team leaves the project and files accessible until the project is deleted",
  () =>
    withCallers(function* ({ admin, reader }) {
      const team = yield* admin({ method: "POST", path: "/api/workbench/teams", body: teamInput });
      const teamPath = `/api/workbench/teams/${(team.body as { id: string }).id}`;
      const input = {
        requestId: "detach-project",
        name: "Detach",
        teamId: (team.body as { id: string }).id,
        workDirectory: "~/work/detach",
      };
      const project = yield* admin({
        method: "POST",
        path: "/api/workbench/projects",
        body: input,
      });
      const projectPath = `/api/workbench/projects/${(project.body as { id: string }).id}`;
      const uploaded = yield* admin({
        method: "POST",
        path: `${projectPath}/materials`,
        file: { name: "keep.txt", content: "retained" },
      });
      expect(uploaded.status).toBe(201);
      const materialId = (uploaded.body as { material: { materialId: string } }).material
        .materialId;
      const download = `${projectPath}/materials/${materialId}/download`;

      expect((yield* reader({ method: "DELETE", path: teamPath })).status).toBe(403);
      expect(yield* admin({ method: "DELETE", path: teamPath })).toEqual({ status: 204, body: "" });
      expect((yield* admin({ method: "DELETE", path: teamPath })).status).toBe(204);
      expect(
        (yield* admin({ method: "POST", path: "/api/workbench/teams", body: teamInput })).status,
      ).toBe(404);
      expect((yield* admin({ method: "GET", path: projectPath })).body).toEqual({
        ...(project.body as object),
        teamId: null,
      });
      expect(yield* admin({ method: "GET", path: download })).toEqual({
        status: 200,
        body: "retained",
      });

      expect((yield* reader({ method: "DELETE", path: projectPath })).status).toBe(403);
      expect((yield* admin({ method: "DELETE", path: projectPath })).status).toBe(204);
      expect((yield* admin({ method: "DELETE", path: projectPath })).status).toBe(204);
      for (const path of [projectPath, `${projectPath}/activity`, download]) {
        expect((yield* admin({ method: "GET", path })).status).toBe(404);
      }
      expect(
        (yield* admin({
          method: "POST",
          path: "/api/workbench/projects",
          body: { ...input, teamId: null },
        })).status,
      ).toBe(404);
      expect((yield* admin({ method: "GET", path: "/api/workbench/summary" })).body).toEqual({
        teams: 0,
        projects: 0,
        tasks: 0,
      });
    }),
);

it.effect("task deletion is source and project scoped and updates activity totals", () =>
  withCallers(function* ({ admin, reader }) {
    const base = "/api/workbench/projects/activity-a";
    const goal = `${base}/goals/goal-a`;
    const manual = `${base}/tasks/manual-old`;
    expect((yield* reader({ method: "DELETE", path: goal })).status).toBe(403);
    for (const path of [
      `${base}/tasks/goal-a`,
      `${base}/goals/manual-old`,
      `${base}/tasks/manual-b`,
    ]) {
      expect((yield* admin({ method: "DELETE", path })).status).toBe(404);
    }
    for (const path of [goal, manual, goal, manual]) {
      expect((yield* admin({ method: "DELETE", path })).status).toBe(204);
    }
    const activity = yield* admin({ method: "GET", path: `${base}/activity` });
    expect((activity.body as { tasks: { id: string }[] }).tasks.map(({ id }) => id)).toEqual([
      "manual-foreign",
      "manual-new",
    ]);
    expect((yield* admin({ method: "GET", path: "/api/workbench/summary" })).body).toEqual({
      teams: 0,
      projects: 2,
      tasks: 4,
    });
    expect((yield* admin({ method: "DELETE", path: base })).status).toBe(204);
    expect((yield* admin({ method: "DELETE", path: goal })).status).toBe(404);
    expect((yield* admin({ method: "GET", path: "/api/workbench/summary" })).body).toEqual({
      teams: 0,
      projects: 1,
      tasks: 2,
    });
  }, activityFixture),
);

it.effect("normal authenticated routes share the project store and persist real file bytes", () =>
  withCallers(function* (callers) {
    const project = yield* callers.admin({
      method: "POST",
      path: "/api/workbench/projects",
      body: { requestId: "files-project", name: "文件项目" },
    });
    expect(project.status).toBe(201);
    const projectId = (project.body as { id: string }).id;
    const path = `/api/workbench/projects/${projectId}/materials`;
    expect((yield* callers.anonymous({ method: "GET", path })).status).toBe(401);
    expect((yield* callers.reader({ method: "GET", path })).status).toBe(403);
    const uploaded = yield* callers.admin({
      method: "POST",
      path,
      file: { name: "说明.txt", content: "normal route actual bytes" },
    });
    expect(uploaded.status).toBe(201);
    const materialId = (uploaded.body as { material: { materialId: string } }).material.materialId;
    const downloaded = yield* callers.admin({
      method: "GET",
      path: `${path}/${materialId}/download`,
    });
    expect(downloaded.status).toBe(200);
    expect(downloaded.body).toBe("normal route actual bytes");
    expect(
      (yield* callers.admin({
        method: "GET",
        path: `/api/workbench/projects/missing/materials/${materialId}/download`,
      })).status,
    ).toBe(404);
  }),
);

it.effect("an admin creates projects with a trimmed name and edits them in place", () =>
  withCallers(function* (callers) {
    const team = yield* callers.admin({
      method: "POST",
      path: "/api/workbench/teams",
      body: teamInput,
    });
    const teamId = (team.body as { id: string }).id;

    expect(
      (yield* callers.anonymous({
        method: "POST",
        path: "/api/workbench/projects",
        body: { ...projectInput, teamId },
      })).status,
    ).toBe(401);

    // A blank name is rejected with the field located, and the retry that works keeps its id.
    const blank = yield* callers.admin({
      method: "POST",
      path: "/api/workbench/projects",
      body: { requestId: "request-project-blank", name: "   " },
    });
    expect(blank.status).toBe(400);
    expect(blank.body).toMatchObject({ error: { code: "validation_failed", field: "name" } });

    const created = yield* callers.admin({
      method: "POST",
      path: "/api/workbench/projects",
      body: { ...projectInput, teamId },
    });
    expect(created.status).toBe(201);
    const project = created.body as {
      id: string;
      name: string;
      teamId: string | null;
      workDirectory: string | null;
    };
    expect(project.name).toBe("招聘运营");
    expect(project.teamId).toBe(teamId);

    // Retrying the same submission does not create a second project.
    const retry = yield* callers.admin({
      method: "POST",
      path: "/api/workbench/projects",
      body: { ...projectInput, teamId },
    });
    expect(retry.status).toBe(201);
    expect((retry.body as { id: string }).id).toBe(project.id);

    // An unknown team cannot be attached.
    const unknownTeam = yield* callers.admin({
      method: "POST",
      path: "/api/workbench/projects",
      body: {
        requestId: "request-project-unknown-team",
        name: "薪酬核算",
        teamId: "team-does-not-exist",
      },
    });
    expect(unknownTeam.status).toBe(400);

    // The unassigned list holds projects without a team; the team list holds this one.
    const teamProjects = yield* callers.admin({
      method: "GET",
      path: `/api/workbench/projects?teamId=${teamId}`,
    });
    expect(teamProjects.body).toEqual({
      projects: [{ ...project, taskCount: 0, workflowCount: 0 }],
    });
    const unassigned = yield* callers.admin({
      method: "GET",
      path: "/api/workbench/projects?unassigned=true",
    });
    expect(unassigned.body).toEqual({ projects: [] });

    // Editing keeps the project id and can clear the team and directory.
    const updated = yield* callers.admin({
      method: "PUT",
      path: `/api/workbench/projects/${project.id}`,
      body: { name: "招聘运营二期", teamId: null, workDirectory: "~/work/recruiting" },
    });
    expect(updated.status).toBe(200);
    expect(updated.body).toEqual({
      id: project.id,
      name: "招聘运营二期",
      teamId: null,
      workDirectory: "~/work/recruiting",
    });
    const afterUpdate = yield* callers.admin({
      method: "GET",
      path: "/api/workbench/projects?unassigned=true",
    });
    expect(
      (afterUpdate.body as { projects: Array<{ id: string }> }).projects.map((p) => p.id),
    ).toEqual([project.id]);

    expect(
      (yield* callers.admin({ method: "GET", path: "/api/workbench/projects/no-such-project" }))
        .status,
    ).toBe(404);

    const summary = yield* callers.admin({ method: "GET", path: "/api/workbench/summary" });
    expect(summary.body).toEqual({ teams: 1, projects: 1, tasks: 0 });
  }),
);
