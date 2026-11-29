import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentHttpApi, ProjectId } from "@t3tools/contracts";
import { vi } from "vite-plus/test";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as SqlClient from "effect/sql/SqlClient";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as AuthHttp from "../auth/http.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { WorkflowAgents } from "../workflows/WorkflowAgents.ts";
import { layerSchema } from "../../../../packages/workbench-adapters/src/sqlite/schema.ts";
import { GoalProject } from "./goalProjectLocation.ts";
import * as Goals from "./WorkbenchGoals.ts";
import * as GoalStore from "./WorkbenchGoalStore.ts";
import * as GoalRoutes from "./goals.ts";

const credential = "goal-integration-test-credential";
class AuthTestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.auth) {}
const config = Layer.effect(
  ServerConfig.ServerConfig,
  Effect.gen(function* () {
    const current = yield* ServerConfig.ServerConfig;
    return {
      ...current,
      mode: "web",
      devUrl: new URL("http://127.0.0.1:5173"),
      devAuthToken: Redacted.make(credential),
    } satisfies ServerConfig.ServerConfig["Service"];
  }),
).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-goal-http-" })));

const fixtures = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO workbench_teams VALUES ('team-1','team-request','Team','','','','admin','admin')`;
    yield* sql`INSERT INTO workbench_projects VALUES ('project-1','project-request','team-1','Project','/tmp/goal-http','','','admin','admin')`;
    yield* sql`CREATE TABLE workbench_organization_revisions (team_id TEXT, revision INTEGER, snapshot TEXT)`;
    const role = (id: string, parentIds: string[]) => ({
      id,
      parentIds,
      name: id,
      type: "role",
      responsibility: id,
      assignee: { kind: "agent", instanceId: "instance-1" },
      prompt: "",
      tools: [],
      tokenLimit: null,
      models: ["model-1"],
      reviewRules: [],
    });
    const snapshot = JSON.stringify({
      organization: { rootNodeId: "root", nodes: [role("root", []), role("leaf", ["root"])] },
    });
    yield* sql`INSERT INTO workbench_organization_revisions VALUES ('team-1',1,${snapshot})`;
  }),
);

const withServer = <Value>(
  test: (handler: (request: Request) => Promise<Response>, calls: string[]) => Promise<Value>,
) => {
  const calls: string[] = [];
  const requests = new Map<string, string>();
  const agents = Layer.succeed(
    WorkflowAgents,
    WorkflowAgents.of({
      start: (input) =>
        Effect.sync(() => {
          calls.push(input.origin.step);
          requests.set(input.key, input.origin.step);
          return { threadId: input.thread ?? `thread-${input.origin.step}`, turnId: input.key };
        }),
      result: (turn) =>
        Effect.succeed({
          ending: "completed" as const,
          detail: "",
          reply: "",
          output:
            requests.get(turn.turnId) === "plan"
              ? {
                  message: "Delegate",
                  needsInput: false,
                  steps: [
                    {
                      id: "leaf",
                      nodeId: "leaf",
                      input: "Research",
                      dependsOn: [],
                      expectedOutput: "Evidence",
                      taskType: "research",
                    },
                  ],
                }
              : "Formal team report",
        }),
      interrupt: () => Effect.succeed("ended" as const),
    }),
  );
  const providers = Layer.mock(ProviderRegistry)({
    getProviders: Effect.succeed([
      {
        instanceId: "instance-1",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        status: "ready",
        availability: "available",
        models: [{ slug: "model-1" }],
      } as never,
    ]),
  });
  const goalLayer = Goals.layer.pipe(
    Layer.provide(
      Layer.succeed(GoalProject, {
        resolve: () => Effect.succeed(ProjectId.make("native-project")),
      }),
    ),
    Layer.provide(GoalStore.layerDatabase),
    Layer.provide(agents),
    Layer.provide(providers),
  );
  const auth = EnvironmentAuth.layer.pipe(
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(ServerEnvironment.layerIdentity),
  );
  const routes = Layer.mergeAll(
    Layer.unwrap(
      Effect.map(Goals.WorkbenchGoals, (service) =>
        GoalRoutes.layer.pipe(
          HttpRouter.provideRequest(Layer.succeed(Goals.WorkbenchGoals, service)),
        ),
      ),
    ).pipe(Layer.provide(goalLayer)),
    HttpApiBuilder.layer(AuthTestApi).pipe(
      Layer.provide(AuthHttp.layer),
      Layer.provide(AuthHttp.layerAuthenticatedAuth),
    ),
  ).pipe(
    Layer.provideMerge(auth),
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provide(fixtures.pipe(Layer.provide(layerSchema))),
    Layer.provideMerge(SqlitePersistence.layerConfig),
    Layer.provide(config),
    Layer.provide(HttpPlatform.layer.pipe(Layer.provideMerge(Etag.layerWeak))),
    HttpRouter.provideRequest(NodeCrypto.layer),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  return Effect.acquireUseRelease(
    Effect.sync(() => HttpRouter.toWebHandler(routes, { disableLogger: true })),
    ({ handler }) => Effect.promise(() => test(handler, calls)),
    ({ dispose }) => Effect.promise(dispose),
  );
};
const send = (
  handler: (request: Request) => Promise<Response>,
  method: string,
  path: string,
  cookie = "",
  body?: unknown,
) =>
  handler(
    new Request(`http://127.0.0.1${path}`, {
      method,
      headers: { cookie, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
const signIn = async (handler: (request: Request) => Promise<Response>, token = credential) => {
  const response = await send(handler, "POST", "/api/auth/browser-session", "", {
    credential: token,
  });
  expect(response.status).toBe(200);
  return response.headers.getSetCookie()[0]!.split(";", 1)[0]!;
};
const path = "/api/workbench/projects/project-1/goals";

it.effect("mounts the goal API behind real T3 browser authentication and admin scope", () =>
  withServer(async (handler, calls) => {
    expect((await send(handler, "POST", path, "", { goal: "Report", requestId: "1" })).status).toBe(
      401,
    );
    const admin = await signIn(handler);
    const pairing = await send(handler, "POST", "/api/auth/pairing-token", admin, {
      scopes: ["orchestration:read"],
    });
    const reader = await signIn(
      handler,
      ((await pairing.json()) as { credential: string }).credential,
    );
    expect(
      (await send(handler, "POST", path, reader, { goal: "Report", requestId: "1" })).status,
    ).toBe(403);
    expect((await send(handler, "GET", `${path}/unknown`, reader)).status).toBe(403);
    expect(
      (
        await send(handler, "POST", `${path}/unknown/messages`, reader, {
          text: "Hello",
          requestId: "1",
        })
      ).status,
    ).toBe(403);
    expect(calls).toEqual([]);
  }),
);

it.effect(
  "rejects node/thread overrides and cross-project sends before agent work and returns only the goal wire shape",
  () =>
    withServer(async (handler, calls) => {
      const admin = await signIn(handler);
      for (const override of [
        { nodeId: "leaf" },
        { threadId: "internal-thread" },
        { rootNodeId: "leaf" },
        { actor: "someone" },
      ]) {
        expect(
          (
            await send(handler, "POST", path, admin, {
              goal: "Report",
              requestId: "invalid",
              ...override,
            })
          ).status,
        ).toBe(400);
      }
      expect(
        (
          await send(handler, "POST", `${path}?threadId=internal-thread`, admin, {
            goal: "Report",
            requestId: "query",
          })
        ).status,
      ).toBe(400);
      expect(calls).toEqual([]);
      const submission = await send(handler, "POST", path, admin, {
        goal: "Report",
        requestId: "valid",
      });
      expect(submission.status).toBe(200);
      const accepted = (await submission.json()) as { taskId: string };
      expect(Object.keys(accepted)).toEqual(["taskId"]);
      await vi.waitFor(async () => {
        const response = await send(handler, "GET", `${path}/${accepted.taskId}`, admin);
        expect(await response.json()).toMatchObject({ status: "completed" });
      });
      const snapshot = await send(handler, "GET", `${path}/${accepted.taskId}`, admin);
      const task = await snapshot.json();
      if (typeof task !== "object" || !task) throw new Error("Expected a goal snapshot");
      expect(Object.keys(task).sort()).toEqual(
        ["taskId", "goal", "status", "message", "result", "steps"].sort(),
      );
      expect(task).toMatchObject({ status: "completed", result: { text: "Formal team report" } });
      expect(
        await (
          await send(handler, "POST", path, admin, { goal: "Report", requestId: "valid" })
        ).json(),
      ).toEqual(accepted);
      expect(
        (await send(handler, "POST", path, admin, { goal: "Different", requestId: "valid" }))
          .status,
      ).toBe(409);
      const before = [...calls];
      for (const override of [{ nodeId: "leaf" }, { threadId: "thread-leaf" }]) {
        expect(
          (
            await send(handler, "POST", `${path}/${accepted.taskId}/messages`, admin, {
              text: "Hello",
              requestId: "bad-message",
              ...override,
            })
          ).status,
        ).toBe(400);
      }
      const otherPath = `/api/workbench/projects/other/goals/${accepted.taskId}`;
      expect((await send(handler, "GET", otherPath, admin)).status).toBe(404);
      expect(
        (
          await send(handler, "POST", `${otherPath}/messages`, admin, {
            text: "Hello",
            requestId: "cross-project",
          })
        ).status,
      ).toBe(404);
      expect(calls).toEqual(before);
      expect(
        (
          await send(handler, "POST", `${path}/${accepted.taskId}/messages`, admin, {
            text: "Explain the report",
            requestId: "followup",
          })
        ).status,
      ).toBe(200);
      await vi.waitFor(() => expect(calls.at(-1)).toBe("message"));
    }),
);
