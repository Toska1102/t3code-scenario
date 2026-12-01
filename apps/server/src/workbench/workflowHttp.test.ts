import * as NodeSqlite from "node:sqlite";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AUTH_REQUEST_REPLAY_SCOPE_HEADER,
  AuthSettingsWriteScope,
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
  ProviderInstanceId,
} from "@t3tools/contracts";
import {
  decodeJsonReply,
  type Runner,
} from "@t3tools/provider-core/server/textGenerationOperations";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as HttpRouter from "effect/http/HttpRouter";
import * as SqlClient from "effect/sql/SqlClient";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";
import * as WorkbenchWorkflows from "./WorkbenchWorkflows.ts";
import * as WorkflowHttp from "./workflowHttp.ts";
import * as WorkflowBootstrap from "./workflowBootstrap.ts";
import { createWorkflowHttpClient } from "../../../workbench-web/src/workflows/workflowHttpClient.ts";

const authLayer = EnvironmentAuth.layer.pipe(
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ServerEnvironment.layerIdentity),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "workflow-auth-test-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.live(
  "serves the real authenticated HTTP client, pins actor and project, and hands dispatch the confirmed snapshot",
  () =>
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const sql = yield* SqlClient.SqlClient;
      const config = yield* ServerConfig.ServerConfig;
      const filesystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const session = yield* auth.issueSession({
        subject: "actual-admin",
        scopes: [AuthSettingsWriteScope],
      });
      const rotated = yield* auth.issueSession({
        subject: "actual-admin",
        scopes: [AuthSettingsWriteScope],
      });
      const otherPrincipal = yield* auth.issueSession({
        subject: "another-admin",
        scopes: [AuthSettingsWriteScope],
      });
      const pairingA = yield* auth.issueSession({
        subject: "one-time-token",
        scopes: [AuthSettingsWriteScope],
      });
      const pairingB = yield* auth.issueSession({
        subject: "one-time-token",
        scopes: [AuthSettingsWriteScope],
      });
      const operator = yield* auth.issueSession({
        subject: "operator",
        scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      });
      const readOnly = yield* auth.issueSession({
        subject: "reader",
        scopes: [AuthOrchestrationReadScope],
      });
      const replayScope = yield* auth.requestReplayScope(session);
      expect(yield* auth.requestReplayScope(rotated)).toBe(replayScope);
      expect(yield* auth.requestReplayScope(otherPrincipal)).not.toBe(replayScope);
      expect(yield* auth.requestReplayScope(pairingA)).not.toBe(
        yield* auth.requestReplayScope(pairingB),
      );
      const directory = yield* filesystem.makeTempDirectoryScoped({ prefix: "workflow-http-" });
      const dbPath = path.join(directory, "statev2.sqlite");
      let db = new NodeSqlite.DatabaseSync(dbPath);
      db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE workbench_teams(id TEXT PRIMARY KEY,request_id TEXT NOT NULL UNIQUE,name TEXT NOT NULL,description TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,created_by TEXT NOT NULL,updated_by TEXT NOT NULL) WITHOUT ROWID;
    CREATE TABLE workbench_projects(id TEXT PRIMARY KEY,request_id TEXT NOT NULL UNIQUE,team_id TEXT REFERENCES workbench_teams(id),name TEXT NOT NULL,work_directory TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,created_by TEXT NOT NULL,updated_by TEXT NOT NULL) WITHOUT ROWID;
    CREATE TABLE workbench_organization_revisions(team_id TEXT,revision INTEGER,snapshot TEXT,saved_by TEXT);
    INSERT INTO workbench_teams VALUES('team','team-request','Hiring team','','now','now','admin','admin');
    INSERT INTO workbench_projects VALUES('project','project-request','team','Hiring',NULL,'now','now','admin','admin'),('other','other-request','team','Other',NULL,'now','now','admin','admin');`);
      db.prepare("INSERT INTO workbench_organization_revisions VALUES('team',7,?,'admin')").run(
        JSON.stringify({
          team: { name: "Team", description: "" },
          organization: {
            rootNodeId: "root",
            nodes: [
              {
                id: "root",
                name: "Recruiter",
                responsibility: "Review candidate skills",
                prompt: "Compare evidence",
                parentIds: [],
                assignee: { kind: "agent", instanceId: "codex-real" },
                tools: ["read"],
                tokenLimit: 8000,
                models: ["raw-model-id"],
                reviewRules: [],
              },
            ],
          },
        }),
      );
      let generatedSteps: unknown = [];
      const generationRequests: Array<{ operation: string; cwd: string; prompt: string }> = [];
      const runner: Runner = (request) => {
        generationRequests.push(request);
        return decodeJsonReply(request, "fixture", JSON.stringify({ steps: generatedSteps }));
      };
      const routes = (production = false, model = false) =>
        HttpRouter.toWebHandler(
          (production
            ? WorkflowBootstrap.layer.pipe(
                Layer.provide(Layer.succeed(ServerConfig.ServerConfig, { ...config, dbPath })),
                Layer.provide(Layer.succeed(SqlClient.SqlClient, sql)),
              )
            : WorkflowHttp.layer.pipe(
                Layer.provide(
                  WorkbenchWorkflows.layer.pipe(
                    Layer.provide(Layer.succeed(WorkbenchWorkflows.WorkflowDatabase, { db })),
                  ),
                ),
              )
          ).pipe(
            Layer.provide(Layer.succeed(EnvironmentAuth.EnvironmentAuth, auth)),
            Layer.provide(NodeCrypto.layer),
            Layer.provide(
              model
                ? Layer.mergeAll(
                    ServerSettings.layerTest({
                      textGenerationModelSelection: {
                        instanceId: ProviderInstanceId.make("workflow-writer"),
                        model: "fixture-model",
                      },
                    }),
                    Layer.mock(TextGenerators.TextGenerators)({
                      runner: () => Effect.succeed(runner),
                    }),
                  )
                : Layer.empty,
            ),
          ),
          { disableLogger: true },
        );
      let { handler, dispose } = routes();
      yield* Effect.promise(async () => {
        const base = "/api/workbench/projects/project/workflows";
        const request = (
          path: string,
          method = "GET",
          body?: unknown,
          token = session.token,
          expectedScope?: string,
        ) =>
          handler(
            new Request(`http://localhost${path}`, {
              method,
              headers: {
                authorization: `Bearer ${token}`,
                "content-type": "application/json",
                ...(expectedScope ? { [AUTH_REQUEST_REPLAY_SCOPE_HEADER]: expectedScope } : {}),
              },
              ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            }),
            Context.empty(),
          );
        const transport: typeof fetch = async (input, init) =>
          handler(
            new Request(`http://localhost${String(input)}`, {
              ...init,
              headers: { ...init?.headers, authorization: `Bearer ${session.token}` },
            }),
            Context.empty(),
          );
        try {
          expect(
            (await handler(new Request(`http://localhost${base}`), Context.empty())).status,
          ).toBe(401);
          expect((await request(base, "POST", {}, readOnly.token)).status).toBe(403);
          expect((await request(base, "GET", undefined, operator.token)).status).toBe(403);
          expect(
            (await request(base, "POST", { submissionKey: "malformed", materials: "no" })).status,
          ).toBe(400);
          const injected = await request(base, "POST", {
            submissionKey: "injected",
            materials: [],
            inputFields: 123,
            memberIds: "forged",
            baseVersionNumber: 99,
          });
          expect(injected.status).toBe(200);
          const injectedDraft: unknown = await injected.json();
          expect(injectedDraft).toMatchObject({
            value: { inputFields: [], memberIds: [], baseVersionNumber: null },
          });
          const client = createWorkflowHttpClient("project", {
            fetch: transport,
            submissionKey: "create-once",
          });
          const created = await client.createWorkflowDraft({
            description: "Review candidates",
            materials: [],
          });
          expect(created.ok).toBe(true);
          if (!created.ok) return;
          const draft = created.value;
          const creation = {
            submissionKey: "create-once",
            description: "Review candidates",
            materials: [],
          };
          const retry = await request(base, "POST", creation, rotated.token, replayScope);
          expect(await retry.json()).toEqual(created);
          const staleTab = await request(base, "POST", creation, otherPrincipal.token, replayScope);
          expect(staleTab.status).toBe(409);
          expect(await staleTab.json()).toMatchObject({
            error: { code: "auth.replayScope.changed" },
          });
          const mismatch = await request(base, "POST", { ...creation, description: "Changed" });
          expect(mismatch.status).toBe(409);
          expect(await mismatch.json()).toMatchObject({
            error: { code: "workflow.submission.conflict" },
          });
          db.prepare("INSERT INTO workbench_workflow_submissions VALUES(?,?,?)").run(
            "project",
            "legacy-creation",
            draft.id,
          );
          const legacy = await request(base, "POST", {
            ...creation,
            submissionKey: "legacy-creation",
          });
          expect(legacy.status).toBe(409);
          expect(await legacy.json()).not.toHaveProperty("value");
          const isolatedIds = new Set([draft.id]);
          for (const principal of [otherPrincipal, pairingA, pairingB]) {
            const response = await request(base, "POST", creation, principal.token);
            expect(response.status).toBe(200);
            const body = (await response.json()) as { value: { id: string } };
            expect(isolatedIds.has(body.value.id)).toBe(false);
            isolatedIds.add(body.value.id);
            const repeat = await request(base, "POST", creation, principal.token);
            expect(await repeat.json()).toEqual(body);
          }
          const snapshot = await client.loadEditor(draft.id);
          expect(snapshot.teamGraph).toMatchObject({
            teamId: "team",
            revision: 7,
            nodes: [{ binding: { instanceId: "codex-real" }, model: "raw-model-id" }],
          });
          expect(
            (await request(`/api/workbench/projects/other/workflows/${draft.id}`)).status,
          ).toBe(404);
          expect(await client.generateSteps(draft)).toMatchObject({
            ok: false,
            problems: [{ code: "generator.unavailable" }],
          });
          expect((await request(`${base}/${draft.id}/generate`, "POST", { draft })).status).toBe(
            503,
          );
          const input = {
            ...draft,
            name: "Review",
            deliverable: "Report",
            memberIds: ["root"],
            inputFields: [
              {
                key: "position",
                label: "Position",
                kind: "shortText" as const,
                required: true,
                description: "",
              },
            ],
            steps: [
              {
                id: "review",
                title: "Review",
                ownerId: "root",
                mode: "execution" as const,
                dependsOn: [],
                position: { x: 0, y: 0 },
                config: {
                  prompt: "Review candidates",
                  inputRefs: [{ kind: "dispatch" as const, fieldKey: "position" }],
                  outputKey: "report",
                  outputLabel: "Report",
                  producesDeliverable: true,
                  tools: "read",
                  tokens: 4000,
                  model: "raw-model-id",
                },
              },
            ],
          };
          const confirmationResponse = await request(`${base}/${draft.id}/confirm`, "POST", {
            draft: input,
            actor: "forged-user",
            projectId: "other",
          });
          expect(confirmationResponse.status).toBe(200);
          const confirmation = await confirmationResponse.json();
          expect(confirmation).toMatchObject({
            ok: true,
            value: {
              projectId: "project",
              versionId: `${draft.id}/v1`,
              draftRevision: 1,
              confirmedBy: `actual-admin:${session.sessionId}`,
            },
          });
          expect(await client.confirmDraft(input)).toEqual(confirmation);
          expect(await client.saveDraft(input)).toMatchObject({
            ok: false,
            problems: [{ code: "draft.revision.conflict" }],
          });
          const dispatch = await client.getDispatchDefinition(draft.id, 1);
          expect(await client.getDispatchForm(draft.id, 1)).toEqual(dispatch.form);
          expect((await request(`${base}/${draft.id}/versions?beforeVersion=bad`)).status).toBe(
            400,
          );
          expect(dispatch).toMatchObject({
            form: { title: "Review", fields: [{ id: "position", required: true }] },
            snapshot: {
              workflowVersionId: `${draft.id}/v1`,
              projectId: "project",
              teamId: "team",
              steps: [
                {
                  id: "review",
                  agentInstanceId: "codex-real",
                  model: "raw-model-id",
                  brief: "Review candidates\n{position}",
                },
              ],
              hardLimits: [
                { kind: "token", value: "4000", stepId: "review" },
                { kind: "tool", value: "read", stepId: "review" },
              ],
            },
          });
          await dispose();
          db.close();
          db = new NodeSqlite.DatabaseSync(dbPath);
          ({ handler, dispose } = routes(true));
          const afterRestart = createWorkflowHttpClient("project", {
            fetch: transport,
            submissionKey: "create-once",
          });
          const replayed = await request(base, "POST", creation, rotated.token, replayScope);
          expect(await replayed.json()).toMatchObject({ ok: true, value: { id: draft.id } });
          expect(await afterRestart.confirmDraft(input)).toEqual(confirmation);
          expect(await afterRestart.getDispatchDefinition(draft.id, 1)).toEqual(dispatch);
          expect(await afterRestart.listHistory(draft.id)).toHaveLength(1);
          const confirmed = (await client.loadEditor(draft.id)).draft;
          expect(confirmed.revision).toBe(2);
          expect(await afterRestart.confirmDraft(confirmed)).toEqual(confirmation);
          expect(await afterRestart.listHistory(draft.id)).toHaveLength(1);
          const revision = await client.startRevision(draft.id, 1);
          expect(revision.revision).toBe(3);
          expect((await client.getVersion(draft.id, 1)).name).toBe("Review");
          expect(
            (
              await request(`${base}/${draft.id}/revisions`, "POST", {
                versionNumber: 1,
                revision: confirmed.revision,
              })
            ).status,
          ).toBe(409);
          expect(
            (await request(`${base}/${draft.id}`, "PUT", { draft: { ...input, id: "different" } }))
              .status,
          ).toBe(400);
          expect(await afterRestart.generateSteps(revision)).toMatchObject({
            ok: true,
            value: ["gen-1"],
          });
          expect((await afterRestart.loadEditor(draft.id)).draft.steps[0]?.id).toBe("gen-1");
          expect(await afterRestart.getDispatchDefinition(draft.id, 1)).toEqual(dispatch);
          await dispose();
          ({ handler, dispose } = routes(true, true));
          const modelDraft = (await afterRestart.loadEditor(draft.id)).draft;
          generatedSteps = [{ ...input.steps[0], id: "model-review" }];
          expect(await afterRestart.generateSteps(modelDraft)).toEqual({
            ok: true,
            value: ["model-review"],
          });
          expect(generationRequests).toHaveLength(1);
          expect(generationRequests[0]).toMatchObject({
            operation: "generateWorkflowDraft",
            cwd: config.cwd,
          });
          const generationInput = JSON.parse(generationRequests[0]!.prompt.split("\n").at(-1)!);
          expect(generationInput.project).toMatchObject({ id: "project", teamId: "team" });
          expect(generationInput.teamGraph.nodes.map((node: { id: string }) => node.id)).toEqual([
            "root",
          ]);
          expect(generationInput.teamGraph.nodes[0]).toMatchObject({
            responsibility: "Review candidate skills",
            prompt: "Compare evidence",
          });
          const generatedDraft = (await afterRestart.loadEditor(draft.id)).draft;
          generatedSteps = [{ ...input.steps[0], ownerId: "outside-project" }];
          expect(
            (await request(`${base}/${draft.id}/generate`, "POST", { draft: generatedDraft }))
              .status,
          ).toBe(422);
          generatedSteps = "invalid structured output";
          const failedGeneration = await request(`${base}/${draft.id}/generate`, "POST", {
            draft: generatedDraft,
          });
          expect(failedGeneration.status).toBe(502);
          expect(await afterRestart.loadDraft(draft.id)).toEqual(generatedDraft);
          expect(await afterRestart.getDispatchDefinition(draft.id, 1)).toEqual(dispatch);
          const v2Draft = {
            ...generatedDraft,
            name: "Review v2",
            inputFields: [
              ...generatedDraft.inputFields,
              {
                key: "resume",
                label: "Resume",
                kind: "file" as const,
                required: true,
                description: "Candidate resume",
              },
            ],
          };
          expect(await afterRestart.confirmDraft(v2Draft)).toMatchObject({
            ok: true,
            value: { versionNumber: 2, versionId: `${draft.id}/v2` },
          });
          const secondDispatch = await afterRestart.getDispatchDefinition(draft.id, 2);
          expect(secondDispatch.form.fields).toHaveLength(2);
          expect(secondDispatch.form.fields[1]).toMatchObject({
            id: "resume",
            kind: "file",
            required: true,
          });
          expect(secondDispatch.snapshot.workflowVersionId).toBe(`${draft.id}/v2`);
          expect(await afterRestart.getDispatchForm(draft.id, 1)).toEqual(dispatch.form);
          expect(await afterRestart.getDispatchForm(draft.id, 2)).toEqual(secondDispatch.form);
          expect(
            (await afterRestart.listHistory(draft.id, 2)).map((version) => version.versionNumber),
          ).toEqual([1]);
          expect(await afterRestart.getDispatchDefinition(draft.id, 1)).toEqual(dispatch);
        } finally {
          await dispose();
          db.close();
        }
      });
    }).pipe(Effect.provide(authLayer), Effect.scoped),
);
