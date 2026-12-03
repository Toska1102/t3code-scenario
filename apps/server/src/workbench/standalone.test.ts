// @effect-diagnostics-next-line nodeBuiltinImport:off -- Fetch normalizes Host; use raw HTTP for the invalid Host case.
import * as NodeHttp from "node:http";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Seed persisted review state before starting the standalone process.
import * as NodeSqlite from "node:sqlite";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { createWorkbenchReviewSqliteStore } from "../../../../packages/workbench-adapters/src/sqlite/workbenchReviewSqliteStore.ts";
import { createWorkbenchReviewService } from "../../../../packages/workbench-core/src/tasks/workbenchReviewService.ts";

const workbenchLine = /^Workbench URL: (http:\/\/\S+)$/;

const awaitWorkbenchUrl = (output: ChildProcessSpawner.ChildProcessHandle["all"]) =>
  output.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.takeUntil((line) => workbenchLine.test(line)),
    Stream.runCollect,
    Effect.map((startup) => {
      const workbenchUrl = workbenchLine.exec(startup.at(-1) ?? "")?.[1];
      assert(workbenchUrl, `Workbench exited before announcing its URL:\n${startup.join("\n")}`);
      return new URL(workbenchUrl);
    }),
  );

it.live("opens the standalone Workbench and keeps general T3 routes closed", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "workbench-launch-" });
    const client = `${home}/client`;
    yield* fs.makeDirectory(client);
    yield* fs.writeFileString(
      `${client}/index.html`,
      "<!doctype html><title>Agent Workbench</title>",
    );
    const path = yield* Path.Path;
    const cwd = yield* path.fromFileUrl(new URL("../../", import.meta.url));
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const preflight = yield* spawner.spawn(
      ChildProcess.make(
        process.execPath,
        [
          "src/workbench-main.ts",
          "--base-dir",
          `${home}/preflight`,
          "--static-dir",
          client,
          "--check-install",
        ],
        { cwd, env: { HOME: home, PATH: "/usr/bin:/bin" } },
      ),
    );
    const preflightOutput = yield* preflight.all.pipe(Stream.decodeText(), Stream.runCollect);
    assert.equal(yield* preflight.exitCode, 0);
    assert.notMatch(preflightOutput.join(""), /Workbench URL/);
    assert.isTrue(yield* fs.exists(`${home}/preflight/userdata/statev2.sqlite`));
    const child = yield* spawner.spawn(
      ChildProcess.make(
        process.execPath,
        ["src/workbench-main.ts", "--port", "0", "--static-dir", client, "--no-browser"],
        { cwd, env: { HOME: home, PATH: "/usr/bin:/bin" } },
      ),
    );
    const url = yield* awaitWorkbenchUrl(child.all);
    assert.equal(url.hostname, "127.0.0.1");
    assert.equal(url.hash, "");
    assert.equal(url.pathname, "/");
    yield* Effect.promise(async () => {
      // @effect-diagnostics-next-line globalFetch:off -- Exercise the public listener with a standard browser-compatible request.
      const request = (path: string, init?: RequestInit) => fetch(new URL(path, url), init);
      assert.match(await (await request("/")).text(), /Agent Workbench/);
      assert.equal((await request("/api/workbench/teams")).status, 401);
      assert.equal((await request("/api/workbench/projects/example/materials")).status, 401);
      assert.equal((await request("/api/workbench/projects/example/chat/roles")).status, 401);
      const foreignHostStatus = await new Promise((resolve, reject) => {
        NodeHttp.get(new URL("/", url), { headers: { host: "workbench.example" } }, (response) => {
          response.resume();
          resolve(response.statusCode);
        }).on("error", reject);
      });
      assert.equal(foreignHostStatus, 403);
      const foreignOrigin = await request("/api/auth/local-workbench-session", {
        method: "POST",
        headers: { origin: "http://127.0.0.1:1" },
      });
      assert.equal(foreignOrigin.status, 403);
      assert.equal(
        (await request("/api/auth/local-workbench-session", { method: "POST" })).status,
        403,
      );
      assert.equal(
        (
          await request("/api/auth/local-workbench-session", {
            method: "POST",
            headers: { origin: url.origin, "sec-fetch-site": "cross-site" },
          })
        ).status,
        403,
      );
      assert.equal((await request("/api/auth/browser-session", { method: "POST" })).status, 404);
      const paired = await request("/api/auth/local-workbench-session", {
        method: "POST",
        headers: { origin: url.origin },
      });
      assert.equal(paired.status, 204);
      const cookie = paired.headers.getSetCookie()[0]?.split(";", 1)[0];
      assert(cookie);
      const headers = { cookie };
      const teams = await request("/api/workbench/teams", { headers });
      assert.equal(teams.status, 200);
      assert.deepEqual(await teams.json(), { teams: [] });
      const runtime = await request("/api/workbench/workflow-runtime", { headers });
      assert.deepEqual(await runtime.json(), { workflowsEnabled: true });
      const agents = await request("/api/workbench/agents", { headers });
      assert.equal(agents.status, 200);
      const created = await request("/api/workbench/projects", {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ requestId: "chat-project", name: "Chat project" }),
      });
      assert.equal(created.status, 201);
      const { id } = (await created.json()) as { id: string };
      const roles = await request(`/api/workbench/projects/${id}/chat/roles`, { headers });
      assert.equal(roles.status, 200);
      assert.deepEqual(await roles.json(), []);
      for (const path of [
        "/api/projects",
        "/api/orchestration/shell",
        "/ws",
        "/threads/example",
        "/mcp",
        "/.well-known/t3/environment",
        "/assets/missing.js",
      ]) {
        assert.equal((await request(path, { headers })).status, 404, path);
      }
      for (const path of [
        "/api/auth/websocket-ticket",
        "/api/workbench/projects/demo/workflows/example/first-dispatch",
      ]) {
        assert.equal((await request(path, { method: "POST", headers })).status, 404, path);
      }
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live(
  "one local reviewer signs separate gates across standalone restarts and browser sessions",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "workbench-review-" });
      yield* fs.writeFileString(
        `${home}/index.html`,
        "<!doctype html><title>Agent Workbench</title>",
      );
      const path = yield* Path.Path;
      const cwd = yield* path.fromFileUrl(new URL("../../", import.meta.url));
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const baseDir = `${home}/data`;
      const start = (flag: string) =>
        spawner.spawn(
          ChildProcess.make(
            process.execPath,
            [
              "src/workbench-main.ts",
              "--base-dir",
              baseDir,
              "--port",
              "0",
              "--static-dir",
              home,
              flag,
            ],
            { cwd, env: { HOME: home, PATH: "/usr/bin:/bin" } },
          ),
        );
      yield* Effect.scoped(
        Effect.gen(function* () {
          const preflight = yield* start("--check-install");
          const output = yield* preflight.all.pipe(Stream.decodeText(), Stream.runCollect);
          assert.equal(yield* preflight.exitCode, 0, output.join(""));
        }),
      );
      yield* Effect.sync(() => {
        using database = new NodeSqlite.DatabaseSync(`${baseDir}/userdata/statev2.sqlite`);
        database
          .prepare(`INSERT INTO workbench_projects
        (id, request_id, name, created_at, updated_at, created_by, updated_by)
        VALUES ('review-project', 'fixture-project', 'Review project', '2026-01-01', '2026-01-01', 'fixture', 'fixture')`)
          .run();
        database
          .prepare(`INSERT INTO workbench_goals (task_id, project_id, request_id, goal, snapshot)
        VALUES ('review-task', 'review-project', 'fixture-goal', 'Review goal', ?)`)
          .run(JSON.stringify({ status: "completed", steps: [] }));
        const reviews = createWorkbenchReviewService({
          store: createWorkbenchReviewSqliteStore(database),
        });
        reviews.createTask({
          taskId: "review-task",
          steps: [
            { stepId: "draft", dependsOn: [], executor: "Research" },
            ...[
              ["archived", "Archived reviewer", "historical-reviewer"],
              ["editor", "Editor", "former-editor"],
              ["publisher", "Publisher", "former-publisher"],
            ].map(([stepId, executor, reviewerId]) => ({
              stepId: stepId!,
              executor: executor!,
              reviewerId: reviewerId!,
              dependsOn: ["draft"],
              assignedReviewerOnly: true,
            })),
          ],
        });
        reviews.completeStep({ taskId: "review-task", stepId: "draft" });
        reviews.decideReview(
          { taskId: "review-task", stepId: "archived", attempt: 1, decision: "approve" },
          { actorId: "historical-reviewer" },
        );
      });

      const withBrowser = <A>(
        check: (request: (path: string, body?: unknown) => Promise<unknown>) => Promise<A>,
      ) =>
        Effect.scoped(
          Effect.gen(function* () {
            const child = yield* start("--no-browser");
            const url = yield* awaitWorkbenchUrl(child.all);
            return yield* Effect.promise(async () => {
              // @effect-diagnostics-next-line globalFetch:off -- Exercise the public standalone listener.
              const send = (path: string, init: RequestInit) => fetch(new URL(path, url), init);
              const login = await send("/api/auth/local-workbench-session", {
                method: "POST",
                headers: { origin: url.origin },
              });
              assert.equal(login.status, 204);
              const cookie = login.headers.getSetCookie()[0]?.split(";", 1)[0];
              assert(cookie);
              return check(async (path, body) => {
                const response = await send(path, {
                  headers: { cookie, "content-type": "application/json" },
                  ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
                });
                const result: unknown = await response.json();
                assert.equal(response.status, 200, JSON.stringify(result));
                return result;
              });
            });
          }),
        );
      const snapshot = "/api/workbench/tasks/review-task/review";
      const activity = "/api/workbench/projects/review-project/activity";
      type ReviewSnapshot = {
        currentUserId: string;
        task: {
          reviews: Array<{
            stepId: string;
            status: string;
            assignedReviewerId: string;
            effectiveReviewerId?: string;
            decidedByActorId?: string;
          }>;
        };
      };
      const decision = (stepId: string) => ({
        taskId: "review-task",
        stepId,
        attempt: 1,
        decision: "approve",
        requestId: `approve-${stepId}`,
      });
      const first = yield* withBrowser(async (request) => {
        const { currentUserId, task } = (await request(snapshot)) as ReviewSnapshot;
        assert.deepEqual(
          task.reviews
            .filter((review) => review.status === "open")
            .map(({ stepId, assignedReviewerId, effectiveReviewerId }) => [
              stepId,
              assignedReviewerId,
              effectiveReviewerId,
            ]),
          [
            ["editor", "former-editor", currentUserId],
            ["publisher", "former-publisher", currentUserId],
          ],
        );
        const project = (await request(activity)) as { tasks: Array<{ pendingReviews: unknown }> };
        assert.deepEqual(project.tasks[0]?.pendingReviews, [
          { stepId: "editor", attempt: 1 },
          { stepId: "publisher", attempt: 1 },
        ]);
        assert.deepEqual(await request("/api/workbench/reviews"), {
          reviews: [
            {
              taskId: "review-task",
              stepId: "editor",
              attempt: 1,
              assignedReviewerId: "former-editor",
              effectiveReviewerId: currentUserId,
              executor: "Editor",
            },
            {
              taskId: "review-task",
              stepId: "publisher",
              attempt: 1,
              assignedReviewerId: "former-publisher",
              effectiveReviewerId: currentUserId,
              executor: "Publisher",
            },
          ],
        });
        const editor = await request("/api/workbench/reviews/decide", decision("editor"));
        return { currentUserId, editor };
      });
      yield* withBrowser(async (request) => {
        const before = (await request(snapshot)) as ReviewSnapshot;
        assert.equal(before.currentUserId, first.currentUserId);
        assert.deepEqual(
          await request("/api/workbench/reviews/decide", decision("editor")),
          first.editor,
        );
        await request("/api/workbench/reviews/decide", decision("publisher"));
        assert.deepEqual(await request("/api/workbench/reviews"), { reviews: [] });
        const after = (await request(snapshot)) as ReviewSnapshot;
        assert.deepEqual(
          after.task.reviews.map(({ stepId, status, assignedReviewerId, decidedByActorId }) => [
            stepId,
            status,
            assignedReviewerId,
            decidedByActorId,
          ]),
          [
            ["archived", "approved", "historical-reviewer", "historical-reviewer"],
            ["editor", "approved", "former-editor", first.currentUserId],
            ["publisher", "approved", "former-publisher", first.currentUserId],
          ],
        );
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
