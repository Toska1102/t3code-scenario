import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentHttpApi,
  TaskDetailTaskRecord,
  type TaskDetailSnapshot,
  type TaskDetailHistoryPage,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as Stream from "effect/Stream";

import { KeyValues, layerKeyValues } from "../workflows/stepServices.ts";
import * as Workflows from "../workflows/Workflows.ts";
import * as WorkflowEngine from "../workflows/WorkflowEngine.ts";
import { WorkflowAgents } from "../workflows/WorkflowAgents.ts";
import * as WorkflowStore from "../workflows/WorkflowStore.ts";
import Migration from "../persistence/Migrations/110_Workflows.ts";
import SkippedMigration from "../persistence/Migrations/113_WorkflowSkippedRuns.ts";
import TagsMigration from "../persistence/Migrations/115_WorkflowRunTags.ts";
import SenderMigration from "../persistence/Migrations/117_WorkflowMailSender.ts";
import PoolsMigration from "../persistence/Migrations/118_WorkflowPools.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as AuthHttp from "../auth/http.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as TaskDetail from "./TaskDetail.ts";
import * as TaskDetailThreads from "./TaskDetailThreads.ts";
import * as DispatchStore from "./WorkbenchDispatchStore.ts";
import { layer } from "./taskDetailHttp.ts";

const credential = "internal-task-adapter-test-credential";
const decodeTask = Schema.decodeUnknownEffect(TaskDetailTaskRecord);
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
).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-task-detail-http-" })));
const layerAuth = EnvironmentAuth.layer.pipe(
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ServerEnvironment.layerIdentity),
  Layer.provide(layerConfig),
);

it.effect(
  "authenticates task reads, pins step history and denies every legacy send without side effects",
  () =>
    Effect.gen(function* () {
      const database = NodeSqliteClient.layer({ filename: ":memory:" });
      const program = Effect.gen(function* () {
        yield* Migration;
        yield* SkippedMigration;
        yield* TagsMigration;
        yield* SenderMigration;
        yield* PoolsMigration;
        const engine = yield* Layer.build(
          Layer.mergeAll(
            WorkflowStore.layer,
            WorkflowEngine.layer([]).pipe(Layer.provide(Layer.mock(WorkflowAgents)({}))),
          ),
        );
        const workflows = yield* Effect.provide(Workflows.Workflows, engine);
        const kv = yield* KeyValues.pipe(Effect.provide(layerKeyValues));
        const seed = (key: string, value: unknown) => kv.set(key, JSON.stringify(value));
        const store = yield* Effect.provide(WorkflowStore.WorkflowStore, engine);
        yield* store.runStarted({
          runId: "run-025",
          workflow: "workbench-executor",
          version: 1,
          engineTag: "test",
          idempotencyKey: "dispatch-025",
          input: {},
        });
        for (const [stepId, threadId, environmentId] of [
          ["draft", "thread-draft", null],
          ["publish", "thread-publish", "env-remote"],
          ["hidden", "thread-hidden", null],
        ] as const) {
          yield* store.stepStarted("run-025", `step/${stepId}`, "agent");
          yield* store.stepThread("run-025", `step/${stepId}`, threadId, environmentId, "turn-1");
        }
        yield* store.stepStarted("run-025", "review/hidden", "ask");
        yield* store.waitOpened({
          runId: "run-025",
          workflow: "workbench-executor",
          name: "review/approval/attempt/2",
          key: undefined,
          token: "review-wait",
          schemaJson: "{}",
          requestJson: JSON.stringify({
            kind: "review",
            data: {
              reviewId: "approval",
              stepId: "draft",
              taskId: "task-025",
              attempt: 2,
              output: "Second attempt output",
              files: [{ materialId: "report-id", name: "Report.txt" }],
            },
          }),
          watchJson: null,
          deadline: null,
        });
        yield* seed("workbench/task/task-025", {
          taskId: "task-025",
          projectId: "project-a",
          teamId: "team-a",
          dispatchKey: "dispatch-025",
          workflowVersionId: "wf-1@2",
          executorName: "workbench-executor",
          executorVersion: 1,
          input: { title: "Actual task" },
          status: "launched",
          runId: "run-025",
          createdAt: "2026-11-27T00:00:00Z",
          updatedAt: "2026-11-27T00:00:00Z",
          snapshot: {
            projectId: "project-a",
            teamId: "team-a",
            workflowVersionId: "wf-1@2",
            reviews: [{ id: "approval", stepId: "draft", title: "Approve output" }],
            steps: [
              { id: "draft", name: "Draft", agentInstanceId: "pi", model: "test", brief: "Write" },
              {
                id: "publish",
                name: "Publish",
                agentInstanceId: "pi",
                model: "test",
                brief: "Publish",
                dependsOn: ["draft"],
              },
            ],
          },
        });
        const readTargets: TaskDetailThreads.TaskThreadTarget[] = [];
        const dispatch = yield* DispatchStore.WorkbenchDispatchStore.pipe(
          Effect.provide(DispatchStore.layer.pipe(Layer.provide(layerKeyValues))),
        );
        for (const mode of [
          "own-run",
          "other-run",
          "late-thread",
          "known-thread",
          "hidden-thread",
        ] as const) {
          let detailReads = 0;
          const runChanges =
            mode === "late-thread"
              ? Stream.fromEffect(
                  store
                    .stepThread("run-025", "step/draft", "late-thread", null, "turn-2")
                    .pipe(Effect.as("run-025")),
                )
              : mode === "own-run"
                ? Stream.make("run-025")
                : mode === "other-run"
                  ? Stream.make("another-run")
                  : Stream.empty;
          const events = yield* Effect.flatMap(TaskDetail.TaskDetail, (service) =>
            Stream.runCollect(service.watch("project-a", "task-025")),
          ).pipe(
            Effect.provide(
              TaskDetail.layer.pipe(
                Layer.provide(
                  Layer.mergeAll(
                    Layer.succeed(WorkflowStore.WorkflowStore, store),
                    Layer.succeed(Workflows.Workflows, {
                      ...workflows,
                      get: (runId) =>
                        workflows.get(runId).pipe(
                          Effect.tap(() =>
                            Effect.sync(() => {
                              detailReads += 1;
                            }),
                          ),
                        ),
                      runChanges: Stream.concat(Stream.make(null), runChanges),
                    }),
                    Layer.succeed(DispatchStore.WorkbenchDispatchStore, {
                      ...dispatch,
                      subscribe: Effect.succeed(Stream.empty),
                    }),
                    Layer.succeed(TaskDetailThreads.TaskDetailThreads, {
                      history: () => Effect.die("watch must not read messages"),
                      changes:
                        mode === "known-thread"
                          ? Stream.make("thread-draft")
                          : mode === "hidden-thread"
                            ? Stream.fromIterable(
                                Array.from({ length: 100 }, () => "thread-hidden"),
                              )
                            : Stream.empty,
                    }),
                  ),
                ),
              ),
            ),
          );
          expect(events).toEqual(
            mode === "hidden-thread" || mode === "other-run" ? ["resync"] : ["resync", "resync"],
          );
          expect(detailReads).toBe(mode === "own-run" || mode === "late-thread" ? 3 : 2);
          yield* store.stepThread("run-025", "step/draft", "thread-draft", null, "turn-1");
        }
        const web = yield* Effect.acquireRelease(
          Effect.sync(() =>
            HttpRouter.toWebHandler(
              Layer.mergeAll(
                HttpApiBuilder.layer(AuthTestApi).pipe(
                  Layer.provide(AuthHttp.layer),
                  Layer.provide(AuthHttp.layerAuthenticatedAuth),
                ),
                layer.pipe(
                  Layer.provide(TaskDetail.layer),
                  Layer.provide(Layer.succeed(Workflows.Workflows, workflows)),
                  Layer.provide(Layer.succeed(DispatchStore.WorkbenchDispatchStore, dispatch)),
                  Layer.provide(Layer.succeed(WorkflowStore.WorkflowStore, store)),
                  Layer.provide(
                    Layer.succeed(TaskDetailThreads.TaskDetailThreads, {
                      history: (target) =>
                        target.threadId === "unavailable-thread"
                          ? Effect.fail(
                              new TaskDetailThreads.TaskDetailThreadError({
                                message: "Thread unavailable",
                              }),
                            )
                          : Effect.sync(() => {
                              readTargets.push(target);
                              return {
                                messages: [
                                  {
                                    id: `${target.threadId}/message-1`,
                                    role: "assistant" as const,
                                    text: target.threadId,
                                    status: "sent" as const,
                                  },
                                ],
                                nextPosition: null,
                              };
                            }),
                      changes: Stream.empty,
                    }),
                  ),
                ),
              ).pipe(
                Layer.provideMerge(layerAuth),
                Layer.provide(layerConfig),
                Layer.provideMerge(ServerSecretStore.layer.pipe(Layer.provide(layerConfig))),
                Layer.provide(HttpPlatform.layer.pipe(Layer.provideMerge(Etag.layerWeak))),
                Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
              ),
              { disableLogger: true },
            ),
          ),
          (handler) => Effect.promise(handler.dispose),
        );
        const authRequest = (path: string, body: unknown, cookie?: string) =>
          Effect.promise(() =>
            web.handler(
              new Request(`http://localhost${path}`, {
                method: "POST",
                headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
                body: JSON.stringify(body),
              }),
            ),
          );
        const login = yield* authRequest("/api/auth/browser-session", { credential });
        expect(login.status).toBe(200);
        const cookie = login.headers.getSetCookie()[0]!.split(";", 1)[0]!;
        const pairing = yield* authRequest(
          "/api/auth/pairing-token",
          { scopes: ["orchestration:read"] },
          cookie,
        );
        const readerLogin = yield* authRequest(
          "/api/auth/browser-session",
          yield* Effect.promise(() => pairing.json()),
        );
        const readerCookie = readerLogin.headers.getSetCookie()[0]!.split(";", 1)[0]!;
        const get = (project: string, suffix = "", session = cookie) =>
          Effect.promise(() =>
            web.handler(
              new Request(
                `http://localhost/api/workbench/projects/${project}/tasks/task-025${suffix}`,
                {
                  headers: { cookie: session },
                },
              ),
            ),
          );
        const settingsPair = yield* authRequest(
          "/api/auth/pairing-token",
          { scopes: ["settings:write"] },
          cookie,
        );
        const settingsLogin = yield* authRequest(
          "/api/auth/browser-session",
          yield* Effect.promise(() => settingsPair.json()),
        );
        const settingsCookie = settingsLogin.headers.getSetCookie()[0]!.split(";", 1)[0]!;
        for (const suffix of [
          "",
          "/workflow-version",
          "/execution/result",
          "/reviews/approval/2/output",
          "/messages",
          "/events",
        ]) {
          const denied = yield* get("project-a", suffix, settingsCookie);
          expect(denied.status).toBe(403);
          expect(yield* Effect.promise(() => denied.json())).toMatchObject({
            requiredPermission: "orchestration:read",
          });
        }
        const response = yield* get("project-a");
        expect(response.status).toBe(200);
        const snapshot = (yield* Effect.promise(() => response.json())) as TaskDetailSnapshot;
        expect(snapshot).toMatchObject({
          taskId: "task-025",
          workflowVersion: "wf-1@2",
          status: "running",
          agentTrail: { available: false },
          graph: {
            steps: [
              { id: "draft", status: "running" },
              { id: "publish", status: "running" },
              { id: "approval", status: "pending" },
            ],
          },
        });
        expect(snapshot.activities.map((activity) => activity.stepId)).toEqual([
          null,
          null,
          "draft",
          "publish",
          null,
          null,
        ]);
        expect(
          snapshot.conversations.map(
            (conversation: { scope: { kind: string } }) => conversation.scope.kind,
          ),
        ).toEqual(["observer", "step-thread", "step-thread"]);
        const version = yield* get("project-a", "/workflow-version");
        expect(version.status).toBe(200);
        expect(yield* Effect.promise(() => version.json())).toMatchObject({
          workflowVersionId: "wf-1@2",
        });
        const outputPath = "/reviews/approval/2/output";
        const output = yield* get("project-a", outputPath);
        expect(yield* Effect.promise(() => output.json())).toEqual({
          stepId: "approval",
          attempt: 2,
          text: "Second attempt output",
          files: [{ materialId: "report-id", name: "Report.txt" }],
        });
        const stale = yield* get("project-a", "/reviews/approval/1/output");
        expect(yield* Effect.promise(() => stale.json())).toBeNull();
        expect((yield* get("project-b", outputPath)).status).toBe(404);
        expect((yield* get("project-a", outputPath, "")).status).toBe(401);
        expect((yield* get("project-b")).status).toBe(404);
        expect((yield* get("project-a", "", readerCookie)).status).toBe(403);
        expect((yield* get("project-a", "", "")).status).toBe(401);
        expect((yield* get("project-b", "/events")).status).toBe(404);
        expect((yield* get("project-a", "/events", readerCookie)).status).toBe(403);
        expect((yield* get("project-a", "/events", "")).status).toBe(401);
        const events = yield* get("project-a", "/events");
        expect(events.headers.get("content-type")).toContain("text/event-stream");
        const reader = events.body!.getReader();
        const event = yield* Effect.promise(() => reader.read());
        expect(new TextDecoder().decode(event.value)).toContain("event: resync");
        yield* Effect.promise(() => reader.cancel());
        const history = yield* get("project-a", "/messages?kind=step-thread&stepId=draft");
        expect(history.status).toBe(200);
        expect(yield* Effect.promise(() => history.json())).toEqual({
          messages: [
            {
              id: "thread-draft/message-1",
              role: "assistant",
              text: "thread-draft",
              status: "sent",
            },
          ],
          nextCursor: null,
        });
        expect(readTargets).toEqual([
          { projectId: "project-a", threadId: "thread-draft", environmentId: null },
        ]);
        const observed = yield* get("project-a", "/messages?kind=observer");
        expect(observed.status).toBe(200);
        const observedPage = (yield* Effect.promise(() =>
          observed.json(),
        )) as TaskDetailHistoryPage;
        expect(observedPage).toMatchObject({
          messages: [{ text: "thread-draft" }],
          nextCursor: { stepIndex: 1, afterPosition: -1 },
        });
        const cursorQuery = new URLSearchParams({
          kind: "observer",
          stepIndex: String(observedPage.nextCursor!.stepIndex),
          afterPosition: String(observedPage.nextCursor!.afterPosition),
          binding: observedPage.nextCursor!.binding,
        });
        const observedNext = yield* get("project-a", `/messages?${cursorQuery}`);
        expect(yield* Effect.promise(() => observedNext.json())).toMatchObject({
          messages: [{ text: "thread-publish" }],
          nextCursor: null,
        });
        expect(readTargets.at(-1)).toEqual({
          projectId: "project-a",
          threadId: "thread-publish",
          environmentId: "env-remote",
        });
        readTargets.length = 0;
        yield* store.stepThread(
          "run-025",
          "step/publish",
          "replacement-thread",
          "env-remote",
          "turn-2",
        );
        expect((yield* get("project-a", `/messages?${cursorQuery}`)).status).toBe(404);
        expect(readTargets).toEqual([]);
        yield* store.stepThread(
          "run-025",
          "step/publish",
          "thread-publish",
          "env-remote",
          "turn-1",
        );
        for (const [query, status] of [
          ["kind=step-thread&stepId=hidden", 404],
          ["kind=step-thread&stepId=thread-hidden", 404],
          ["kind=step-thread&stepId=draft&threadId=thread-hidden", 400],
          ["kind=step-thread&stepId=draft&taskId=another-task", 400],
          ["kind=step-thread&stepId=draft&kind=observer", 400],
          ["kind=observer&stepIndex=10&afterPosition=-1&binding=invalid", 404],
          ["kind=observer&stepIndex=0&afterPosition=-1&binding=thread-hidden", 404],
          ["kind=observer&stepIndex=&afterPosition=-1&binding=invalid", 400],
          ["kind=observer&stepIndex=1", 400],
          ["kind=observer&stepIndex=0&afterPosition=NaN", 400],
          ["kind=observer&stepId=draft", 404],
          ["kind=observer&attempt=1", 400],
          ["kind=project-assistant", 403],
          ["kind=root", 400],
        ] as const)
          expect((yield* get("project-a", `/messages?${query}`)).status).toBe(status);
        expect((yield* get("project-b", "/messages?kind=step-thread&stepId=draft")).status).toBe(
          404,
        );
        expect(readTargets).toEqual([]);
        const before = yield* workflows.stored("");
        const runsBefore = yield* workflows.list();
        for (const kind of ["step-thread", "observer", "project-assistant"]) {
          const denied = yield* Effect.promise(() =>
            web.handler(
              new Request(
                "http://localhost/api/workbench/projects/project-a/tasks/task-025/messages",
                {
                  method: "POST",
                  headers: { cookie, "content-type": "application/json" },
                  body: JSON.stringify({
                    scope: {
                      projectId: "project-a",
                      taskId: "task-025",
                      kind,
                      stepId: kind === "step-thread" ? "draft" : null,
                    },
                    text: "Must not reach an agent",
                    requestId: "denied",
                  }),
                },
              ),
            ),
          );
          expect(denied.status).toBe(403);
        }
        const message = {
          scope: {
            projectId: "project-a",
            taskId: "task-025",
            kind: "step-thread",
            stepId: "draft",
          },
          text: "Forbidden",
          requestId: "same-request",
        };
        for (const [body, status] of [
          [{ ...message, scope: { ...message.scope, taskId: "another-task" } }, 404],
          [{ ...message, scope: { ...message.scope, projectId: "project-b" } }, 404],
          [{ ...message, scope: { ...message.scope, stepId: "hidden" } }, 403],
          [{ ...message, scope: { ...message.scope, stepId: "thread-hidden" } }, 403],
          [{ ...message, scope: { ...message.scope, stepId: "publish" } }, 403],
          [{ ...message, scope: { ...message.scope, threadId: "thread-hidden" } }, 400],
          [{ ...message, threadId: "thread-hidden" }, 400],
          [{ ...message, scope: { ...message.scope, kind: "root" } }, 400],
          [{ ...message, scope: null }, 400],
          [{ ...message, text: "" }, 400],
          [null, 400],
          [message, 403],
          [message, 403],
        ] as const)
          expect(
            (yield* authRequest(
              "/api/workbench/projects/project-a/tasks/task-025/messages",
              body,
              cookie,
            )).status,
          ).toBe(status);
        expect(
          (yield* authRequest(
            "/api/workbench/projects/project-b/tasks/task-025/messages",
            message,
            cookie,
          )).status,
        ).toBe(404);
        expect(
          (yield* authRequest(
            "/api/workbench/projects/project-a/tasks/task-025/messages",
            message,
            readerCookie,
          )).status,
        ).toBe(403);
        expect(
          (yield* authRequest("/api/workbench/projects/project-a/tasks/task-025/messages", message))
            .status,
        ).toBe(401);
        expect(readTargets).toEqual([]);
        const malformed = yield* Effect.promise(() =>
          web.handler(
            new Request(
              "http://localhost/api/workbench/projects/project-a/tasks/task-025/messages",
              {
                method: "POST",
                headers: { cookie, "content-type": "application/json" },
                body: "{",
              },
            ),
          ),
        );
        expect(malformed.status).toBe(400);
        expect(yield* workflows.stored("")).toEqual(before);
        expect(yield* workflows.list()).toEqual(runsBefore);
        const savedRecord = yield* decodeTask(
          before.find((row) => row.key === "workbench/task/task-025")?.value,
        );
        yield* seed("workbench/task/foreign-task", {
          ...savedRecord,
          taskId: "foreign-task",
          projectId: "project-b",
          snapshot: { ...savedRecord.snapshot, projectId: "project-b" },
        });
        const listTasks = () =>
          Effect.promise(async () => {
            const response = await web.handler(
              new Request("http://localhost/api/workbench/projects/project-a/tasks", {
                headers: { cookie },
              }),
            );
            return response.json();
          });
        expect(yield* listTasks()).toEqual([
          { taskId: "task-025", title: "Actual task", status: "running" },
        ]);
        yield* store.runPaused("run-025", "Review checkpoint busy");
        const paused = yield* get("project-a");
        expect(yield* Effect.promise(() => paused.json())).toMatchObject({ status: "paused" });
        expect(yield* listTasks()).toEqual([
          { taskId: "task-025", title: "Actual task", status: "paused" },
        ]);
        yield* seed("workbench/task/task-025", { ...savedRecord, status: "failed" });
        const failed = yield* get("project-a");
        expect(yield* Effect.promise(() => failed.json())).toMatchObject({ status: "failed" });
        yield* seed("workbench/task/task-025", savedRecord);
        expect(yield* store.runUnpaused("run-025")).toBe(true);
        const resumed = yield* get("project-a");
        expect(yield* Effect.promise(() => resumed.json())).toMatchObject({ status: "running" });
        const initialResult = yield* get("project-a", "/execution/result");
        expect(yield* Effect.promise(() => initialResult.json())).toBeNull();
        yield* store.runEnded("run-025", "completed", null, null);
        yield* seed("workbench/task/task-025", {
          ...savedRecord,
          status: "completed",
        });
        const unsaved = yield* get("project-a");
        expect(yield* Effect.promise(() => unsaved.json())).toMatchObject({
          status: "pending-delivery",
        });
        const formalResult = {
          resultId: "result/task-025",
          taskId: "task-025",
          summary: "Team conclusion",
          text: "Formal deliverable",
          savedAt: "2026-11-29T00:00:00Z",
        };
        yield* seed("workbench/result/task-025", formalResult);
        const completed = yield* get("project-a");
        expect(yield* Effect.promise(() => completed.json())).toMatchObject({ status: "done" });
        const result = yield* get("project-a", "/execution/result");
        expect(yield* Effect.promise(() => result.json())).toEqual(formalResult);
        expect((yield* get("project-b", "/execution/result")).status).toBe(404);
        yield* store.runStarted({
          runId: "foreign-run",
          workflow: "workbench-executor",
          version: 1,
          engineTag: "test",
          idempotencyKey: "foreign-dispatch",
          input: {},
        });
        yield* seed("workbench/task/task-025", { ...savedRecord, runId: "foreign-run" });
        expect((yield* get("project-a")).status).toBe(503);
        expect((yield* get("project-a", "/messages?kind=step-thread&stepId=draft")).status).toBe(
          503,
        );
        yield* seed("workbench/task/task-025", savedRecord);
        yield* seed("workbench/result/task-025", {
          ...formalResult,
          taskId: "foreign-task",
        });
        expect((yield* get("project-a", "/execution/result")).status).toBe(503);
        yield* seed("workbench/task/task-025", {
          ...savedRecord,
          snapshot: { ...savedRecord.snapshot, workflowVersionId: "wrong-version" },
        });
        expect((yield* get("project-a", "/workflow-version")).status).toBe(503);
        yield* seed("workbench/task/task-025", savedRecord);
        yield* store.stepResult("run-025", "step/draft", "Old draft");
        yield* store.stepEnded("run-025", "step/draft", "completed", null);
        yield* store.stepStarted("run-025", "step/draft/attempt/2", "agent");
        yield* store.stepThread(
          "run-025",
          "step/draft/attempt/2",
          "thread-draft-2",
          null,
          "turn-2",
        );
        yield* store.stepResult("run-025", "step/draft/attempt/2", { text: "**Revised draft**" });
        yield* store.stepEnded("run-025", "step/draft/attempt/2", "completed", null);
        yield* store.stepStarted("run-025", "step/publish/attempt/2", "agent");
        yield* store.stepEnded("run-025", "step/publish/attempt/2", "failed", "Publication failed");
        const detail = yield* get("project-a");
        expect(detail.status).toBe(200);
        const overview = (yield* Effect.promise(() => detail.json())) as TaskDetailSnapshot;
        expect(overview.graph.steps[0]).toMatchObject({ id: "draft", attempt: 2 });
        expect(overview.graph.steps[0]).not.toHaveProperty("output");
        expect(overview.graph.steps[1]).not.toHaveProperty("failureSummary");

        const draft = yield* get("project-a", "/messages?kind=step-thread&stepId=draft&attempt=2");
        expect(draft.status).toBe(200);
        expect(yield* Effect.promise(() => draft.json())).toMatchObject({
          stepDetails: { output: { text: "**Revised draft**" } },
        });
        const publish = yield* get(
          "project-a",
          "/messages?kind=step-thread&stepId=publish&attempt=2",
        );
        expect(publish.status).toBe(200);
        expect(yield* Effect.promise(() => publish.json())).toMatchObject({
          messages: [],
          stepDetails: { failureSummary: "Publication failed" },
        });
        yield* store.stepThread(
          "run-025",
          "step/draft/attempt/2",
          "unavailable-thread",
          null,
          "turn-2",
        );
        const unavailable = yield* get(
          "project-a",
          "/messages?kind=step-thread&stepId=draft&attempt=2",
        );
        expect(unavailable.status).toBe(200);
        expect(yield* Effect.promise(() => unavailable.json())).toMatchObject({
          messages: [],
          historyError: "Task detail is unavailable",
          stepDetails: { output: { text: "**Revised draft**" } },
        });
      });
      yield* program.pipe(Effect.provide(Layer.mergeAll(database, NodeCrypto.layer)));
    }).pipe(Effect.provide(NodeServices.layer)),
);
