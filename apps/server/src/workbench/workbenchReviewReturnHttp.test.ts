import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentHttpApi } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as NodeSqlite from "node:sqlite";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import { createWorkbenchReviewSqliteStore } from "../../../../packages/workbench-adapters/src/sqlite/workbenchReviewSqliteStore.ts";
import { createWorkbenchReviewService } from "../../../../packages/workbench-core/src/tasks/workbenchReviewService.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as AuthHttp from "../auth/http.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { makeReviewOperations } from "./WorkbenchRuntimeReviews.ts";
import { createWorkbenchReviewHttpLayer } from "./workbenchReviewHttp.ts";

const credential = "{{SECRET_9d1f8a2c}}";
class AuthTestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.auth) {}

const layerConfig = Layer.effect(
  ServerConfig.ServerConfig,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    return {
      ...config,
      mode: "web" as const,
      devUrl: new URL("http://127.0.0.1:5173"),
      devAuthToken: Redacted.make(credential),
    };
  }),
).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-review-return-" })));

const layerAuth = EnvironmentAuth.layer.pipe(
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ServerEnvironment.layerIdentity),
  Layer.provide(layerConfig),
);

it.effect(
  "E13: an authenticated review return requests a stop for the exact attempt that used the superseded result",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const filename = yield* fs.makeTempFileScoped({ prefix: "t3-review-return-" });
      const database = yield* Effect.acquireRelease(
        Effect.sync(() => new NodeSqlite.DatabaseSync(filename)),
        (connection) => Effect.sync(() => connection.close()),
      );
      const service = createWorkbenchReviewService({
        store: createWorkbenchReviewSqliteStore(database, { busyTimeoutMs: 0 }),
      });
      const stopRequests: Array<{
        taskId: string;
        attempts: readonly { stepId: string; attempt: number }[];
      }> = [];
      const layer = Layer.mergeAll(
        HttpApiBuilder.layer(AuthTestApi).pipe(
          Layer.provide(AuthHttp.layer),
          Layer.provide(AuthHttp.layerAuthenticatedAuth),
        ),
        createWorkbenchReviewHttpLayer(
          makeReviewOperations(service, {
            stopAfterReturn: (taskId, attempts) =>
              Effect.sync(() => {
                stopRequests.push({ taskId, attempts });
              }),
            manualRuntime: () =>
              Effect.succeed({
                projectId: "project-e13",
                run: { status: "running" as const, retired: false },
              }),
          }),
        ),
      ).pipe(
        Layer.provideMerge(layerAuth),
        Layer.provide(layerConfig),
        Layer.provide(HttpPlatform.layer.pipe(Layer.provideMerge(Etag.layerWeak))),
        Layer.provideMerge(ServerSecretStore.layer.pipe(Layer.provide(layerConfig))),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );
      const { handler } = yield* Effect.acquireRelease(
        Effect.sync(() => HttpRouter.toWebHandler(layer, { disableLogger: true })),
        (web) => Effect.promise(web.dispose),
      );
      const send = (path: string, cookie?: string, body?: unknown) =>
        Effect.promise(() =>
          handler(
            new Request(`http://127.0.0.1${path}`, {
              method: body === undefined ? "GET" : "POST",
              headers: { ...(cookie ? { cookie } : {}), "content-type": "application/json" },
              ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            }),
          ),
        );
      const login = yield* send("/api/auth/browser-session", undefined, { credential });
      const cookie = login.headers.getSetCookie()[0]!.split(";", 1)[0]!;

      // The reviewer identity comes from the authenticated session, never the payload.
      service.createTask({
        taskId: "probe",
        steps: [{ stepId: "review", dependsOn: [], executor: "HR", reviewerId: "seat" }],
      });
      const probe = yield* send("/api/workbench/tasks/probe/review", cookie);
      const { currentUserId } = (yield* Effect.promise(() => probe.json())) as {
        currentUserId: string;
      };

      service.createTask({
        taskId: "task-e13",
        steps: [
          { stepId: "criteria", dependsOn: [], executor: "OD" },
          { stepId: "gate", dependsOn: ["criteria"], executor: "HR", reviewerId: currentUserId },
          { stepId: "consumerInFlight", dependsOn: ["criteria"], executor: "Recruiting" },
          { stepId: "sibling", dependsOn: ["criteria"], executor: "Recruiting" },
        ],
      });
      service.completeStep({ taskId: "task-e13", stepId: "criteria" });
      service.completeStep({ taskId: "task-e13", stepId: "sibling" });
      // What the executor records when it dispatches the consumer's context.
      service.recordConsumption({
        taskId: "task-e13",
        stepId: "consumerInFlight",
        attempt: 1,
        consumed: [{ stepId: "criteria", attempt: 1 }],
      });
      // sibling was dispatched too, and reports it read no upstream output.
      service.recordConsumption({
        taskId: "task-e13",
        stepId: "sibling",
        attempt: 1,
        consumed: [],
      });

      const returned = yield* send("/api/workbench/reviews/decide", cookie, {
        taskId: "task-e13",
        stepId: "gate",
        attempt: 1,
        decision: "return",
        reason: "Criteria missed a must-answer item",
        returnToStepId: "criteria",
        requestId: "e13-return",
      });
      expect(returned.status).toBe(200);
      expect(yield* Effect.promise(() => returned.json())).toMatchObject({
        review: {
          stepId: "gate",
          status: "returned",
          reason: "Criteria missed a must-answer item",
        },
      });

      // A duplicate delivery of the same request yields the same business result.
      const replay = yield* send("/api/workbench/reviews/decide", cookie, {
        taskId: "task-e13",
        stepId: "gate",
        attempt: 1,
        decision: "return",
        reason: "Criteria missed a must-answer item",
        returnToStepId: "criteria",
        requestId: "e13-return",
      });
      expect(replay.status).toBe(200);
      expect(stopRequests).toHaveLength(1);
      expect(stopRequests[0]).toMatchObject({ taskId: "task-e13" });
      expect(stopRequests[0]?.attempts).toContainEqual({ stepId: "consumerInFlight", attempt: 1 });
      expect(stopRequests[0]?.attempts.some(({ stepId }) => stepId === "sibling")).toBe(false);

      const snapshot = yield* send("/api/workbench/tasks/task-e13/review", cookie);
      expect(snapshot.status).toBe(200);
      const { task } = (yield* Effect.promise(() => snapshot.json())) as {
        task: { stepRuns: Record<string, { attempt: number; status: string }> };
      };
      // The consumer that read the returned output stops and takes a fresh attempt,
      // even though it had produced no output of its own yet.
      expect(task.stepRuns.consumerInFlight).toMatchObject({ attempt: 2, status: "pending" });
      expect(task.stepRuns.criteria).toMatchObject({ attempt: 2, status: "pending" });
      // The branch that only shares the structural edge keeps its result.
      expect(task.stepRuns.sibling).toMatchObject({ attempt: 1, status: "succeeded" });
    }).pipe(Effect.provide(NodeServices.layer)),
);
