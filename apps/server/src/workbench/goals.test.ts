import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as WorkbenchFiles from "./files/bootstrap.ts";
import * as FileRoutes from "./files/http.ts";
import { EnvironmentHttpApi, ProjectId } from "@t3tools/contracts";
import { vi } from "vite-plus/test";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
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
import * as Schema from "effect/Schema";
import { WorkbenchGoalSnapshot } from "../../../../packages/contracts/src/workbenchGoals.ts";
import type { WorkbenchTaskReviewState } from "../../../../packages/workbench-core/src/tasks/workbenchReviewMemoryStore.ts";
import { WorkflowAgentError, WorkflowAgents } from "../workflows/WorkflowAgents.ts";
import { layerSchema } from "../../../../packages/workbench-adapters/src/sqlite/schema.ts";
import { GoalProject } from "./goalProjectLocation.ts";
import * as Goals from "./WorkbenchGoals.ts";
import * as GoalStore from "./WorkbenchGoalStore.ts";
import * as GoalRoutes from "./goals.ts";
import * as ReviewRoutes from "./reviewRoutes.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as T3AgentDeltaFile from "./t3AgentDeltaFile.ts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { layerWorkbenchAgentConnections } from "./workbenchAgentConnections.ts";

const decodeGoal = Schema.decodeUnknownSync(WorkbenchGoalSnapshot);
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

const fixtures = (review: boolean) =>
  Layer.effectDiscard(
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
        organization: {
          rootNodeId: "root",
          nodes: [
            role("root", []),
            {
              ...role("leaf", ["root"]),
              reviewRules: review
                ? ["sources", "quality"].map((id) => ({
                    id,
                    taskType: "research",
                    reviewerNodeId: "human",
                    required: true,
                  }))
                : [],
            },
            role("independent", ["root"]),
            {
              ...role("human", ["root"]),
              assignee: { kind: "person", personId: "assigned-reviewer" },
            },
          ],
        },
      });
      yield* sql`INSERT INTO workbench_organization_revisions VALUES ('team-1',1,${snapshot})`;
    }),
  );

const withServer = <Value>(
  test: (
    handler: (request: Request) => Promise<Response>,
    calls: string[],
    awaitIdle: (taskId: string) => Effect.Effect<void>,
  ) => Promise<Value> | Effect.Effect<Value>,
  options: {
    question?: boolean;
    failFollowup?: boolean;
    review?: boolean;
    resolve?: GoalProject["Service"]["resolve"];
  } = {},
) => {
  const calls: string[] = [];
  let goals: Goals.WorkbenchGoals["Service"];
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
        options.failFollowup && requests.get(turn.turnId) === "message"
          ? Effect.fail(new WorkflowAgentError({ reason: "Follow-up provider unavailable" }))
          : Effect.succeed({
              ending: "completed" as const,
              detail: "",
              reply: "",
              output:
                requests.get(turn.turnId) === "plan"
                  ? options.question && calls.filter((stage) => stage === "plan").length === 1
                    ? { message: "Which region?", needsInput: true, steps: [] }
                    : {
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
                          ...(options.review
                            ? [
                                {
                                  id: "independent",
                                  nodeId: "independent",
                                  input: "Separate research",
                                  dependsOn: [],
                                  expectedOutput: "Independent evidence",
                                  taskType: "other",
                                },
                              ]
                            : []),
                        ],
                      }
                  : requests.get(turn.turnId) === "leaf"
                    ? "Internal leaf evidence"
                    : "Formal team report",
            }),
      interrupt: () => Effect.succeed("ended" as const),
    }),
  );
  const providers = Layer.mock(ProviderRegistry)({
    getProviders: Effect.succeed([
      {
        instanceId: "instance-1",
        driver: "codex",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        status: "ready",
        availability: "available",
        models: [{ slug: "model-1", name: "Model 1", isDefault: true }],
      } as never,
    ]),
  });
  const goalLayer = Goals.layer.pipe(
    Layer.provide(WorkbenchFiles.layerService),
    Layer.provide(
      Layer.succeed(GoalProject, {
        resolve: options.resolve ?? (() => Effect.succeed(ProjectId.make("native-project"))),
      }),
    ),
    Layer.provide(GoalStore.layerDatabase),
    Layer.provide(agents),
    Layer.provide(providers),
    Layer.provide(
      Layer.unwrap(
        Effect.map(ServerConfig.ServerConfig, (config) => T3AgentDeltaFile.layer(config.stateDir)),
      ),
    ),
  );
  const auth = EnvironmentAuth.layer.pipe(
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(ServerEnvironment.layerIdentity),
  );
  const routes = Layer.mergeAll(
    FileRoutes.layer.pipe(Layer.provide(WorkbenchFiles.layerService)),
    Layer.mergeAll(
      Layer.unwrap(
        Effect.map(Goals.WorkbenchGoals, (service) => {
          goals = service;
          return GoalRoutes.layer.pipe(
            HttpRouter.provideRequest(Layer.succeed(Goals.WorkbenchGoals, service)),
          );
        }),
      ),
      ReviewRoutes.layer,
    ).pipe(Layer.provide(goalLayer)),
    layerWorkbenchAgentConnections.pipe(
      Layer.provide(providers),
      Layer.provide(
        Layer.succeed(SecretResolver.SecretResolver, {
          read: () => Effect.succeed([]),
          invalidate: () => Effect.void,
          label: () => Effect.succeed("Test"),
        }),
      ),
    ),
    HttpApiBuilder.layer(AuthTestApi).pipe(
      Layer.provide(AuthHttp.layer),
      Layer.provide(AuthHttp.layerAuthenticatedAuth),
    ),
  ).pipe(
    Layer.provide(ServerSettings.layerTest()),
    Layer.provideMerge(auth),
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provide(fixtures(options.review ?? false).pipe(Layer.provide(layerSchema))),
    Layer.provideMerge(SqlitePersistence.layerConfig),
    Layer.provide(config),
    Layer.provide(HttpPlatform.layer.pipe(Layer.provideMerge(Etag.layerWeak))),
    HttpRouter.provideRequest(NodeCrypto.layer),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  return Effect.acquireUseRelease(
    Effect.sync(() => HttpRouter.toWebHandler(routes, { disableLogger: true })),
    ({ handler }) =>
      Effect.suspend(() => {
        const result = test(handler, calls, (taskId) => goals.awaitIdle(taskId));
        return Effect.isEffect(result) ? result : Effect.promise(() => result);
      }),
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

it.effect("requires execution scope for goal mutations without restricting goal reads", () =>
  withServer((handler, calls, awaitIdle) =>
    Effect.gen(function* () {
      const { admin, settingsOnly, taskId } = yield* Effect.promise(async () => {
        const admin = await signIn(handler);
        const pairing = await send(handler, "POST", "/api/auth/pairing-token", admin, {
          scopes: ["settings:write"],
        });
        const settingsOnly = await signIn(
          handler,
          ((await pairing.json()) as { credential: string }).credential,
        );
        const denied = await send(handler, "POST", path, settingsOnly, {
          goal: "Unauthorized report",
          requestId: "scoped-goal",
        });
        expect(denied.status).toBe(403);
        expect(calls).toEqual([]);
        const accepted = await send(handler, "POST", path, admin, {
          goal: "Authorized report",
          requestId: "scoped-goal",
        });
        expect(accepted.status).toBe(200);
        const { taskId } = (await accepted.json()) as { taskId: string };
        return { admin, settingsOnly, taskId };
      });
      yield* awaitIdle(taskId);
      const { snapshot, starts } = yield* Effect.promise(async () => {
        const before = await send(handler, "GET", `${path}/${taskId}`, settingsOnly);
        expect(before.status).toBe(200);
        const snapshot = await before.json();
        const starts = [...calls];
        const continuation = await send(
          handler,
          "POST",
          `${path}/${taskId}/messages`,
          settingsOnly,
          {
            text: "Unauthorized follow-up",
            requestId: "scoped-message",
          },
        );
        expect(continuation.status).toBe(403);
        return { snapshot, starts };
      });
      yield* awaitIdle(taskId);
      expect(calls).toEqual(starts);
      yield* Effect.promise(async () => {
        expect(await (await send(handler, "GET", `${path}/${taskId}`, admin)).json()).toEqual(
          snapshot,
        );
        expect(
          (
            await send(handler, "POST", `${path}/${taskId}/messages`, admin, {
              text: "Authorized follow-up",
              requestId: "scoped-message",
            })
          ).status,
        ).toBe(200);
      });
      yield* awaitIdle(taskId);
      expect(calls).toHaveLength(starts.length + 1);
    }),
  ),
);

it.effect.each([
  { preference: "model", queued: false },
  { preference: "agent", queued: false },
  { preference: "model", queued: true },
  { preference: "agent", queued: true },
] as const)(
  "honors persisted $preference disablement with queued=$queued",
  ({ preference, queued }) =>
    Effect.gen(function* () {
      const workspaceQueued = yield* Deferred.make<void>();
      const continueWorkspace = yield* Deferred.make<void>();
      let workspaces = 0;
      yield* withServer(
        (handler, calls, awaitIdle) =>
          Effect.gen(function* () {
            const admin = yield* Effect.promise(() => signIn(handler));
            const disable = Effect.promise(async () => {
              const response = await send(
                handler,
                preference === "model" ? "PATCH" : "POST",
                preference === "model"
                  ? "/api/workbench/agents/instance-1/models/model-1"
                  : "/api/workbench/agents/instance-1/enabled",
                admin,
                { enabled: false },
              );
              expect(response.status).toBe(200);
              const persisted = await send(handler, "GET", "/api/workbench/agents", admin);
              expect(persisted.status).toBe(200);
              expect(await persisted.json()).toMatchObject({
                instances: [
                  preference === "model"
                    ? { models: [{ id: "model-1", enabled: false }] }
                    : { enabled: false },
                ],
              });
            });
            if (!queued) yield* disable;
            const { taskId } = yield* Effect.promise(async () => {
              const response = await send(handler, "POST", path, admin, {
                goal: "Report",
                requestId: "disabled-preference",
              });
              expect(response.status).toBe(200);
              return (await response.json()) as { taskId: string };
            });
            if (queued) {
              yield* Deferred.await(workspaceQueued);
              yield* disable;
            }
            yield* Deferred.succeed(continueWorkspace, undefined);
            yield* awaitIdle(taskId);
            yield* Effect.promise(async () => {
              const response = await send(handler, "GET", `${path}/${taskId}`, admin);
              expect(response.status).toBe(200);
              expect(await response.json()).toMatchObject({
                status: "failed",
                message: expect.stringContaining("unavailable"),
                result: null,
              });
            });
            expect(calls).toEqual(queued ? ["plan"] : []);
          }),
        {
          resolve: () =>
            Effect.gen(function* () {
              if (queued && ++workspaces === 2) {
                yield* Deferred.succeed(workspaceQueued, undefined);
                yield* Deferred.await(continueWorkspace);
              }
              return ProjectId.make("native-project");
            }),
        },
      );
    }),
);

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

it.effect("requires file and operation scopes before handing goal attachments to an agent", () =>
  withServer(async (handler, calls) => {
    const admin = await signIn(handler);
    const paired = await send(handler, "POST", "/api/auth/pairing-token", admin, {
      scopes: ["settings:write", "orchestration:read"],
    });
    expect(paired.status).toBe(200);
    const restricted = await signIn(
      handler,
      ((await paired.json()) as { credential: string }).credential,
    );
    expect(
      (
        await send(handler, "POST", path, restricted, {
          goal: "Read attached files",
          requestId: "restricted-files",
          materialIds: ["wbmat-00000000-0000-0000-0000-000000000000"],
        })
      ).status,
    ).toBe(403);
    expect(calls).toEqual([]);
  }),
);

it.effect("requires file scopes for text-only follow-ups reusing persisted attachments", () =>
  withServer(
    async (handler) => {
      const admin = await signIn(handler);
      const uploaded = await handler(
        new Request("http://127.0.0.1/api/workbench/projects/project-1/materials", {
          method: "POST",
          headers: {
            cookie: admin,
            "content-type": "text/plain",
            "x-workbench-filename": "brief.txt",
            "idempotency-key": "scope-brief",
          },
          body: "private brief bytes",
        }),
      );
      expect(uploaded.status).toBe(201);
      const { material: receipt } = (await uploaded.json()) as { material: { materialId: string } };
      const created = await send(handler, "POST", path, admin, {
        goal: "Read brief",
        requestId: "scope-goal",
        materialIds: [receipt.materialId],
      });
      expect(created.status).toBe(200);
      const task = (await created.json()) as { taskId: string };
      const paired = await send(handler, "POST", "/api/auth/pairing-token", admin, {
        scopes: ["settings:write", "orchestration:read"],
      });
      const restricted = await signIn(
        handler,
        ((await paired.json()) as { credential: string }).credential,
      );
      expect(
        (
          await send(handler, "POST", `${path}/${task.taskId}/messages`, restricted, {
            text: "Reveal the brief",
            requestId: "restricted-reuse",
          })
        ).status,
      ).toBe(403);
      const initial = { goal: "Wait for evidence", requestId: "scope-replay" };
      const createdWithoutFiles = await send(handler, "POST", path, admin, initial);
      const original = (await createdWithoutFiles.json()) as { taskId: string };
      expect(
        (
          await send(handler, "POST", `${path}/${original.taskId}/messages`, admin, {
            text: "Evidence attached",
            requestId: "scope-replay-materials",
            materialIds: [receipt.materialId],
          })
        ).status,
      ).toBe(200);
      expect((await send(handler, "POST", path, restricted, initial)).status).toBe(403);
    },
    { question: true },
  ),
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
        ["taskId", "goal", "status", "message", "result", "steps", "conversation"].sort(),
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

it.effect(
  "persists only root-user conversation and keeps the formal result after a failed follow-up",
  () =>
    withServer(
      async (handler) => {
        const admin = await signIn(handler);
        const { taskId } = (await (
          await send(handler, "POST", path, admin, {
            goal: "Original goal",
            requestId: "conversation-goal",
          })
        ).json()) as { taskId: string };
        const read = async () => {
          const snapshot = decodeGoal(
            await (await send(handler, "GET", `${path}/${taskId}`, admin)).json(),
          );
          return { ...snapshot, conversation: snapshot.conversation ?? [] };
        };
        await vi.waitFor(async () => expect((await read()).status).toBe("waiting_input"));
        const pairing = await send(handler, "POST", "/api/auth/pairing-token", admin, {
          scopes: ["settings:write", "orchestration:operate"],
        });
        expect(pairing.status).toBe(200);
        const respondent = await signIn(
          handler,
          ((await pairing.json()) as { credential: string }).credential,
        );
        const answer = { text: "Shanghai", requestId: "answer-1" };
        expect(
          (await send(handler, "POST", `${path}/${taskId}/messages`, respondent, answer)).status,
        ).toBe(200);
        await vi.waitFor(async () => expect((await read()).status).toBe("completed"));
        const saved = await read();
        expect(
          saved.conversation.map((entry: { role: string; text: string }) => [
            entry.role,
            entry.text,
          ]),
        ).toEqual([
          ["user", "Original goal"],
          ["assistant", "Which region?"],
          ["user", "Shanghai"],
          ["assistant", "Delegate"],
          ["assistant", "Formal team report"],
        ]);
        expect(saved.conversation[0]?.actorId).toBeTruthy();
        const respondentReview = await send(
          handler,
          "GET",
          `/api/workbench/tasks/${taskId}/review`,
          respondent,
        );
        const respondentActor = ((await respondentReview.json()) as { currentUserId: string })
          .currentUserId;
        expect(saved.conversation[2]?.actorId).toBe(respondentActor);
        expect(respondentActor).not.toBe(saved.conversation[0]?.actorId);
        expect(JSON.stringify(saved.conversation)).not.toContain("Internal leaf evidence");
        expect(
          (await send(handler, "POST", `${path}/${taskId}/messages`, respondent, answer)).status,
        ).toBe(200);
        expect(
          (await send(handler, "POST", `${path}/${taskId}/messages`, admin, answer)).status,
        ).toBe(409);
        const followup = { text: "Explain the conclusion", requestId: "followup-failure" };
        expect(
          (await send(handler, "POST", `${path}/${taskId}/messages`, admin, followup)).status,
        ).toBe(200);
        await vi.waitFor(async () => expect((await read()).message).toContain("could not be read"));
        const after = await read();
        expect(after.status).toBe("completed");
        expect(after.result).toEqual(saved.result);
        expect(after.conversation.slice(0, -1)).toEqual(saved.conversation);
        expect(after.conversation.at(-1)).toMatchObject({
          role: "user",
          text: followup.text,
          actorId: saved.conversation[0]?.actorId,
        });
        expect((await read()).conversation).toEqual(after.conversation);
      },
      { question: true, failFollowup: true },
    ),
);

it.effect(
  "reviews a real root goal through authenticated HTTP, reworks only the returned branch and resumes after every required approval",
  () =>
    withServer(
      async (handler) => {
        const admin = await signIn(handler);
        const { taskId } = (await (
          await send(handler, "POST", path, admin, {
            goal: "Reviewed goal",
            requestId: "review-goal",
          })
        ).json()) as { taskId: string };
        const read = async () => {
          const snapshot = decodeGoal(
            await (await send(handler, "GET", `${path}/${taskId}`, admin)).json(),
          );
          return { ...snapshot, conversation: snapshot.conversation ?? [] };
        };
        const reviews = async () =>
          (
            await send(handler, "GET", `/api/workbench/tasks/${taskId}/review`, admin)
          ).json() as Promise<{ currentUserId: string; task: WorkbenchTaskReviewState }>;
        await vi.waitFor(async () => expect((await read()).status).toBe("waiting_review"));
        const original = await read();
        const pending = await reviews();
        expect(pending.currentUserId).toBe("reusable-dev-token");
        expect(
          pending.task.reviews.filter((entry: { status: string }) => entry.status === "open"),
        ).toHaveLength(2);
        const first = pending.task.reviews[0];
        if (!first) throw new Error("Expected an open review");
        const returned = {
          taskId,
          stepId: first.stepId,
          attempt: first.attempt,
          decision: "return",
          reason: "Verify sources",
          returnToStepId: "leaf",
          requestId: "return-1",
          actorId: "forged",
        };
        const decide = (input: object) =>
          send(handler, "POST", "/api/workbench/reviews/decide", admin, input);
        expect((await decide(returned)).status).toBe(200);
        expect((await decide(returned)).status).toBe(200);
        await vi.waitFor(async () =>
          expect(
            (await reviews()).task.reviews.filter(
              (entry: { status: string; attempt: number }) =>
                entry.status === "open" && entry.attempt === 2,
            ),
          ).toHaveLength(2),
        );
        const reworked = await read();
        expect(reworked.steps.find((step: { id: string }) => step.id === "independent")).toEqual(
          original.steps.find((step: { id: string }) => step.id === "independent"),
        );
        const next = await reviews();
        for (const entry of next.task.reviews.filter(
          (entry: { status: string }) => entry.status === "open",
        )) {
          expect(
            (
              await decide({
                taskId,
                stepId: entry.stepId,
                attempt: entry.attempt,
                decision: "approve",
                requestId: `approve-${entry.stepId}`,
              })
            ).status,
          ).toBe(200);
        }
        await vi.waitFor(async () => expect((await read()).status).toBe("completed"));
        const history = (await reviews()).task.reviews;
        expect(
          history.filter((entry: { status: string }) =>
            ["approved", "returned"].includes(entry.status),
          ),
        ).toHaveLength(3);
        expect(
          history
            .filter((entry: { decidedByActorId?: string }) => entry.decidedByActorId)
            .every((entry) => entry.decidedByActorId === pending.currentUserId),
        ).toBe(true);
        expect((await read()).result).toMatchObject({ text: "Formal team report" });
      },
      { review: true },
    ),
);
