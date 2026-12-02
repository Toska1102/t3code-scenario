// @effect-diagnostics nodeBuiltinImport:off -- Seed a migration conflict and an expired upload without using the wall clock.
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import { SERVER_EXIT_CODE_STATE_DIR_OWNED, WorkbenchProjectChat } from "@t3tools/contracts";
import { getPairingTokenFromUrl } from "@t3tools/shared/remote";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { legacyMaterialId, seedLegacyData } from "./testUtils/legacyData.ts";

const encodePairing = Schema.encodeSync(
  Schema.fromJsonString(Schema.Struct({ credential: Schema.String })),
);

const launch = Effect.fn("Test.launchWorkbench")(function* (
  home: string,
  args: ReadonlyArray<string>,
) {
  const path = yield* Path.Path;
  const cwd = yield* path.fromFileUrl(new URL("../../", import.meta.url));
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* spawner.spawn(
    ChildProcess.make(process.execPath, ["src/workbench-main.ts", ...args], {
      cwd,
      env: { HOME: home, PATH: "/usr/bin:/bin" },
    }),
  );
});

const run = Effect.fn("Test.runWorkbench")(function* (home: string, args: ReadonlyArray<string>) {
  const child = yield* launch(home, args);
  const output = yield* child.all.pipe(Stream.decodeText(), Stream.mkString);
  const code = yield* child.exitCode;
  return { code, output };
}, Effect.scoped);

it.live("creates a separate rollback home without starting the Workbench UI", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "workbench-backup-" });
    const source = `${root}/source`;
    const backup = `${root}/rollback`;
    yield* fs.makeDirectory(`${source}/userdata`, { recursive: true });
    yield* fs.writeFileString(`${source}/userdata/settings.json`, '{"workflowsEnabled":false}\n');
    const result = yield* run(root, ["--base-dir", source, "--backup-to", backup]);
    assert.equal(result.code, 0, result.output);
    assert.equal(
      yield* fs.readFileString(`${backup}/userdata/settings.json`),
      '{"workflowsEnabled":false}\n',
    );
    const repeated = yield* run(root, ["--base-dir", source, "--backup-to", backup]);
    assert.notEqual(repeated.code, 0);
    assert.match(repeated.output, /already exists/i);

    const nested = `${source}/userdata/nested`;
    const overlap = yield* run(root, ["--base-dir", source, "--backup-to", nested]);
    assert.notEqual(overlap.code, 0);
    assert.match(overlap.output, /outside userdata/);
    assert.equal(yield* fs.exists(nested), false);

    const forbidden = `${root}/incomplete`;
    yield* fs.symlink(`${backup}/userdata/settings.json`, `${source}/userdata/linked.json`);
    const unsafe = yield* run(root, ["--base-dir", source, "--backup-to", forbidden]);
    assert.notEqual(unsafe.code, 0);
    assert.match(unsafe.output, /symlinks in userdata/);
    assert.equal(yield* fs.exists(forbidden), false);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const start = Effect.fn("Test.startWorkbench")(function* (
  home: string,
  args: ReadonlyArray<string>,
) {
  const child = yield* launch(home, args);
  const pairingLine = /^Workbench pairing URL: (http:\/\/\S+)$/;
  const startup = yield* child.all.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.takeUntil((line) => pairingLine.test(line)),
    Stream.runCollect,
  );
  const pairingUrl = pairingLine.exec(startup.at(-1) ?? "")?.[1];
  assert(pairingUrl, `Workbench exited before pairing:\n${startup.join("\n")}`);
  const credential = getPairingTokenFromUrl(new URL(pairingUrl));
  assert(credential);
  // @effect-diagnostics-next-line globalFetch:off -- Exercise the application's real loopback listener.
  const request = (route: string, init?: RequestInit) => fetch(new URL(route, pairingUrl), init);
  const cookie = yield* Effect.promise(async () => {
    const paired = await request("/api/auth/browser-session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: encodePairing({ credential }),
    });
    assert.equal(paired.status, 200);
    const cookie = paired.headers.getSetCookie()[0]?.split(";", 1)[0];
    assert(cookie);
    return cookie;
  });
  return { startup, request, get: (route: string) => request(route, { headers: { cookie } }) };
});

const decodeProjectChat = Schema.decodeUnknownSync(WorkbenchProjectChat);

const history = async (
  server: Effect.Success<ReturnType<typeof start>>,
  projectDirectory: string,
) => {
  const project = "/api/workbench/projects/legacy-project";
  const task = `${project}/tasks/saved-task`;
  const download = `${task}/materials/${legacyMaterialId}/download`;
  const getJson = async (route: string) => {
    const response = await server.get(route);
    assert.equal(response.status, 200, route);
    return response.json();
  };
  expect(await getJson("/api/workbench/teams")).toMatchObject({
    teams: [{ id: "legacy-team", name: "Legacy Team" }],
  });
  expect(await getJson("/api/workbench/teams/legacy-team/organization")).toMatchObject({
    revision: 2,
    team: { description: "Organization revision 2" },
  });
  expect(await getJson(project)).toMatchObject({
    id: "legacy-project",
    name: "Project committed to WAL",
    teamId: "legacy-team",
    workDirectory: projectDirectory,
  });
  expect(await getJson(`${task}/workflow-version`)).toMatchObject({
    workflowVersionId: "legacy-workflow@1",
    organizationRevision: 1,
    teamId: "legacy-team",
  });
  expect(await getJson(task)).toMatchObject({ status: "done", completedSteps: 1, totalSteps: 1 });
  expect(await getJson(`${project}/goals/saved-goal`)).toMatchObject({
    taskId: "saved-goal",
    goal: "Archived goal",
    status: "completed",
    result: { text: "Archived goal result" },
  });
  expect(await getJson("/api/workbench/tasks/saved-task/review")).toMatchObject({
    task: {
      reviews: [
        {
          attempt: 1,
          status: "approved",
          assignedReviewerId: "legacy-reviewer",
          decidedByActorId: "legacy-deputy",
        },
      ],
    },
  });
  const chat = decodeProjectChat(await getJson(`${project}/chat`));
  expect(chat.messages.filter((message) => message.taskId === "saved-task")).toEqual([
    expect.objectContaining({
      taskKind: "manual",
      actorId: "workbench",
      kind: "review",
      step: { id: "approval", attempt: 1 },
    }),
  ]);
  const result = await getJson(`${task}/result`);
  expect(result).toMatchObject({
    receipt: {
      state: "saved",
      attemptId: "saved-run",
      text: "Archived delivery",
      files: [{ materialId: legacyMaterialId }],
    },
    materials: [{ materialId: legacyMaterialId }],
  });
  expect(result).not.toHaveProperty("readError");
  const file = await server.get(download);
  assert.equal(file.status, 200);
  assert.equal(await file.text(), "Archived file bytes");
  assert.equal((await server.request(download)).status, 401);
  assert.equal((await server.get(`${project}/tasks/deleted-task`)).status, 404);
  assert.equal((await server.get("/api/workbench/projects/deleted-project")).status, 404);
  assert.equal(
    (
      await server.get(
        `/api/workbench/projects/deleted-project/materials/${legacyMaterialId}/download`,
      )
    ).status,
    404,
  );
};

it.live(
  "reports a failed legacy migration and preserves tasks, reviews and files on rollback and upgrade",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "workbench-migration-" });
      const source = `${root}/source`;
      const candidate = `${root}/candidate`;
      const rollback = `${root}/rollback`;
      const project = `${root}/project`;
      const dbPath = `${candidate}/userdata/statev2.sqlite`;
      const client = `${root}/client`;
      yield* fs.makeDirectory(client);
      yield* fs.writeFileString(
        `${client}/index.html`,
        "<!doctype html><title>Agent Workbench</title>",
      );
      yield* fs.makeDirectory(project);
      yield* fs.makeDirectory(`${source}/userdata`, { recursive: true });
      yield* seedLegacyData(`${source}/userdata`, project);
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const writer = yield* spawner.spawn(
        ChildProcess.make(
          process.execPath,
          [
            "-e",
            `const { DatabaseSync } = require('node:sqlite');
        const db = new DatabaseSync(process.argv[1]);
        db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0");
        db.prepare("UPDATE workbench_projects SET name = ? WHERE id = ?")
          .run("Project committed to WAL", "legacy-project");
        process.exit(0);`,
            `${source}/userdata/statev2.sqlite`,
          ],
          { env: { HOME: root, PATH: "/usr/bin:/bin" } },
        ),
      );
      assert.equal(yield* writer.exitCode, 0);
      assert(yield* fs.exists(`${source}/userdata/statev2.sqlite-wal`));
      for (const destination of [candidate, rollback]) {
        const copy = yield* run(root, ["--base-dir", source, "--backup-to", destination]);
        assert.equal(copy.code, 0, copy.output);
      }
      yield* Effect.sync(() => {
        using db = new NodeSqlite.DatabaseSync(dbPath);
        db.exec("CREATE TABLE workflow_pool_places (fixture TEXT)");
      });
      const args = ["--port", "0", "--static-dir", client, "--no-browser"];
      const broken = yield* run(root, ["--base-dir", candidate, ...args]);
      assert.notEqual(broken.code, 0);
      assert.match(broken.output, /workflow_pool_places already exists/);
      assert(!broken.output.includes("Workbench pairing URL"));
      assert.match(broken.output, /Start the previous version with the pre-upgrade backup/);

      yield* Effect.gen(function* () {
        const recovered = yield* start(root, ["--base-dir", rollback, ...args]);
        yield* Effect.promise(() => history(recovered, project));
      }).pipe(Effect.scoped);

      yield* Effect.sync(() => {
        using db = new NodeSqlite.DatabaseSync(dbPath);
        db.exec("DROP TABLE workflow_pool_places");
      });
      for (const migrated of [true, false]) {
        yield* Effect.gen(function* () {
          const server = yield* start(root, ["--base-dir", candidate, ...args]);
          assert.equal(
            server.startup.some((line) => line.includes("118_WorkflowPools")),
            migrated,
          );
          if (migrated) {
            const expired = `${candidate}/userdata/attachments/pending-5c79c174-e1d6-4887-b138-71b4e05da27e.png`;
            yield* fs.writeFileString(expired, "expired upload");
            yield* Effect.sync(() => NodeFS.utimesSync(expired, 0, 0));
            const competing = yield* run(root, ["--base-dir", candidate, ...args]);
            assert.equal(competing.code, SERVER_EXIT_CODE_STATE_DIR_OWNED, competing.output);
            assert.equal(yield* fs.readFileString(expired), "expired upload");
            const whileRunning = `${root}/while-running`;
            const backup = yield* run(root, ["--base-dir", candidate, "--backup-to", whileRunning]);
            assert.equal(backup.code, SERVER_EXIT_CODE_STATE_DIR_OWNED, backup.output);
            assert.equal(yield* fs.exists(whileRunning), false);
          }
          yield* Effect.promise(() => history(server, project));
        }).pipe(Effect.scoped);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
