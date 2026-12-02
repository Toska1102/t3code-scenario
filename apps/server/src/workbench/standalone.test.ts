// @effect-diagnostics-next-line nodeBuiltinImport:off -- Fetch normalizes Host; use raw HTTP for the invalid Host case.
import * as NodeHttp from "node:http";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { getPairingTokenFromUrl } from "@t3tools/shared/remote";

it.live("pairs into the standalone Workbench and keeps general T3 routes closed", () =>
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
    assert.notMatch(preflightOutput.join(""), /Workbench pairing URL/);
    assert.isTrue(yield* fs.exists(`${home}/preflight/userdata/statev2.sqlite`));
    const child = yield* spawner.spawn(
      ChildProcess.make(
        process.execPath,
        ["src/workbench-main.ts", "--port", "0", "--static-dir", client, "--no-browser"],
        { cwd, env: { HOME: home, PATH: "/usr/bin:/bin" } },
      ),
    );
    const pairingLine = /^Workbench pairing URL: (http:\/\/\S+)$/;
    const startup = yield* child.all.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.takeUntil((line) => pairingLine.test(line)),
      Stream.runCollect,
    );
    const pairingUrl = pairingLine.exec(startup.at(-1) ?? "")?.[1];
    assert(
      pairingUrl,
      `Workbench exited before announcing its pairing URL:\n${startup.join("\n")}`,
    );
    const url = new URL(pairingUrl);
    assert.equal(url.hostname, "127.0.0.1");
    const credential = getPairingTokenFromUrl(url);
    assert(credential);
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
      const foreignOrigin = await request("/api/auth/browser-session", {
        method: "POST",
        headers: { origin: "http://127.0.0.1:1", "content-type": "application/json" },
        body: JSON.stringify({ credential }),
      });
      assert.equal(foreignOrigin.status, 403);
      const paired = await request("/api/auth/browser-session", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ credential }),
      });
      assert.equal(paired.status, 200);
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
