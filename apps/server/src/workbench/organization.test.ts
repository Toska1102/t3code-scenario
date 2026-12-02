import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeSqlite from "node:sqlite";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentHttpApi } from "@t3tools/contracts";
import {
  OrganizationRevisionDetails,
  RoleMemoryHistory,
  type OrganizationRead,
  type SavedRoleMemory,
} from "@t3tools/contracts/workbenchOrganization";
import { expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as SqlClient from "effect/sql/SqlClient";

import {
  createOrganizationClient,
  loadOrganizationEditor,
} from "../../../workbench-web/features/teams/organization/organizationClient.ts";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as AuthHttp from "../auth/http.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as LocalWorkbenchUser from "./LocalWorkbenchUser.ts";
import * as Organization from "./organization.ts";
import { openSqliteWorkflowStore } from "../../../../packages/workbench-adapters/src/sqlite/workflowStore.ts";
import type { WorkflowDraft } from "../../../../packages/workbench-contracts/src/workflow/types.ts";
import type { StoredOrganization } from "../../../../packages/workbench-core/src/teams/organization/SaveOrganization.ts";

const credential = "organization-integration-test-credential";
const decodeRevisionDetails = Schema.decodeUnknownSync(OrganizationRevisionDetails);
const decodeMemoryHistory = Schema.decodeUnknownSync(RoleMemoryHistory);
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
).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-organization-" })));

const teamFixture = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE workbench_teams (
    id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
    description TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    created_by TEXT NOT NULL, updated_by TEXT NOT NULL
  ) WITHOUT ROWID`;
    yield* sql`INSERT INTO workbench_teams VALUES
    ('team-A', 'request-A', 'HR', NULL, '2026-11-27', '2026-11-27', 'creator', 'creator')`;
    yield* sql`CREATE TABLE workbench_projects (
    id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE,
    team_id TEXT REFERENCES workbench_teams(id), name TEXT NOT NULL, work_directory TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    created_by TEXT NOT NULL, updated_by TEXT NOT NULL
  ) WITHOUT ROWID`;
    yield* sql`INSERT INTO workbench_projects VALUES
    ('project-A', 'request-project-A', 'team-A', 'Recruiting project', NULL,
    '2026-11-27', '2026-11-27', 'creator', 'creator')`;
  }),
);

const auth = EnvironmentAuth.layer.pipe(
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ServerEnvironment.layerIdentity),
);

const routes = Layer.mergeAll(
  Organization.layer,
  HttpApiBuilder.layer(AuthTestApi).pipe(
    Layer.provide(AuthHttp.layer),
    Layer.provide(AuthHttp.layerAuthenticatedAuth),
  ),
).pipe(
  Layer.provideMerge(auth),
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provide(teamFixture),
  Layer.provideMerge(SqlitePersistence.layerConfig),
  Layer.provide(config),
  Layer.provide(HttpPlatform.layer.pipe(Layer.provideMerge(Etag.layerWeak))),
  HttpRouter.provideRequest(NodeCrypto.layer),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const withServer = <Value>(
  test: (
    handler: (request: Request) => Promise<Response>,
    databasePath: () => string,
  ) => Promise<Value>,
  localReviewerId?: string,
) => {
  let dbPath = "";
  const capturePath = Layer.effectDiscard(
    Effect.gen(function* () {
      dbPath = (yield* ServerConfig.ServerConfig).dbPath;
    }),
  ).pipe(Layer.provide(config), Layer.provide(NodeServices.layer));
  return Effect.acquireUseRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        Layer.merge(routes, capturePath).pipe(
          Layer.provide(Layer.succeed(LocalWorkbenchUser.LocalWorkbenchUser, localReviewerId)),
        ),
        { disableLogger: true },
      ),
    ),
    ({ handler }) => Effect.promise(() => test(handler, () => dbPath)),
    ({ dispose }) => Effect.promise(dispose),
  );
};

const path = "/api/workbench/teams/team-A/organization";
const send = (
  handler: (request: Request) => Promise<Response>,
  method: string,
  url: string,
  cookie = "",
  body?: unknown,
) =>
  handler(
    new Request(`http://127.0.0.1${url}`, {
      method,
      headers: { cookie, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );

async function signIn(handler: (request: Request) => Promise<Response>, token = credential) {
  const response = await send(handler, "POST", "/api/auth/browser-session", "", {
    credential: token,
  });
  expect(response.status).toBe(200);
  return response.headers.getSetCookie()[0]!.split(";", 1)[0]!;
}

async function withContendedWrite(
  databasePath: string,
  sqlPrefix: string,
  operation: () => Promise<Response>,
) {
  const writer = new NodeSqlite.DatabaseSync(databasePath);
  const execute = NodeSqlite.DatabaseSync.prototype.exec;
  let contended = false;
  try {
    using transaction = vi
      .spyOn(NodeSqlite.DatabaseSync.prototype, "exec")
      .mockImplementation(function (this: NodeSqlite.DatabaseSync, sql: string) {
        if (!sql.startsWith(sqlPrefix) || contended) return execute.call(this, sql);
        execute.call(writer, "BEGIN IMMEDIATE");
        try {
          return execute.call(this, sql);
        } catch (cause) {
          contended = true;
          throw cause;
        } finally {
          execute.call(writer, "ROLLBACK");
        }
      });
    const result = await operation();
    expect(transaction).toHaveBeenCalled();
    expect(contended).toBe(true);
    return result;
  } finally {
    writer.close();
  }
}

it.effect("requires real T3 authentication and the settings scope on the mounted route", () =>
  withServer(async (handler) => {
    expect((await send(handler, "GET", path)).status).toBe(401);
    expect((await send(handler, "PUT", path, "", {})).status).toBe(401);
    const admin = await signIn(handler);
    const pairing = await send(handler, "POST", "/api/auth/pairing-token", admin, {
      scopes: ["orchestration:read"],
    });
    expect(pairing.status).toBe(200);
    const reader = await signIn(
      handler,
      ((await pairing.json()) as { credential: string }).credential,
    );
    expect((await send(handler, "GET", path, reader)).status).toBe(403);
    expect((await send(handler, "PUT", path, reader, {})).status).toBe(403);
    const loaded = await send(handler, "GET", path, admin);
    const body = await loaded.text();
    expect({ status: loaded.status, body }).toMatchObject({ status: 200 });
    expect(JSON.parse(body)).toMatchObject({ revision: 0, team: { name: "HR", description: "" } });
  }),
);

it.effect("offers the authenticated actor as a review assignee for an existing team", () =>
  withServer(async (handler, databasePath) => {
    const url = `${path}/people`;
    expect((await send(handler, "GET", url)).status).toBe(401);
    const admin = await signIn(handler);
    expect((await send(handler, "GET", url.replace("team-A", "missing"), admin)).status).toBe(404);
    const reply = await send(handler, "GET", url, admin);
    expect(reply.status).toBe(200);
    const db = new NodeSqlite.DatabaseSync(databasePath(), { readOnly: true });
    try {
      const session = db.prepare("SELECT subject FROM auth_sessions LIMIT 1").get();
      const self = (await reply.json()) as { people: { id: string; name: string }[] };
      const adminId = self.people[0]!.id;
      expect(self).toEqual({ people: [{ id: adminId, name: "我" }] });
      expect(adminId).not.toBe(session?.subject);
      const pairedIds: string[] = [];
      for (const operator of [1, 2]) {
        const pairing = await send(handler, "POST", "/api/auth/pairing-token", admin, {
          label: "Review operator",
          scopes: ["settings:write", "orchestration:read", "orchestration:operate"],
        });
        expect(pairing.status).toBe(200);
        const paired = await signIn(
          handler,
          ((await pairing.json()) as { credential: string }).credential,
        );
        const directory = (await (await send(handler, "GET", url, paired)).json()) as {
          people: { id: string; name: string }[];
        };
        expect(directory.people).toHaveLength(1);
        const id = directory.people[0]!.id;
        expect(directory).toEqual({ people: [{ id, name: "我" }] });
        expect(id).not.toBe("one-time-token");
        expect(pairedIds).toHaveLength(operator - 1);
        pairedIds.push(id);
      }
      expect(new Set([adminId, ...pairedIds]).size).toBe(3);
      expect(await (await send(handler, "GET", url, admin)).json()).toEqual({
        people: expect.arrayContaining([
          { id: adminId, name: "我" },
          ...pairedIds.map((id) => ({ id, name: id })),
        ]),
      });
      const publicDirectory = JSON.stringify(await (await send(handler, "GET", url, admin)).json());
      for (const row of db.prepare("SELECT session_id FROM auth_sessions").all()) {
        expect(publicDirectory).not.toContain(String(row.session_id));
      }
    } finally {
      db.close();
    }
  }),
);

it.effect(
  "projects persisted workflow references before organization deletion and instance/model disabling",
  () =>
    withServer(async (handler, databasePath) => {
      const admin = await signIn(handler);
      const initial = (await (
        await send(handler, "GET", path, admin)
      ).json()) as StoredOrganization;
      const root = {
        ...initial.organization.nodes[0]!,
        assignee: { kind: "agent" as const, instanceId: "pi-work" },
        models: ["model-a", "model-b"],
      };
      expect(
        (
          await send(handler, "PUT", path, admin, {
            ...initial,
            expectedRevision: 0,
            organization: { ...initial.organization, nodes: [root] },
          })
        ).status,
      ).toBe(200);
      const db = new NodeSqlite.DatabaseSync(databasePath());
      try {
        const store = openSqliteWorkflowStore(db, "project-A");
        const draft: WorkflowDraft = {
          id: "workflow-a",
          revision: 1,
          name: "Candidate review",
          description: "Review candidates",
          status: "draft",
          inputFields: [],
          deliverable: "Review",
          memberIds: [root.id],
          steps: [
            {
              id: "step-a",
              title: "Review",
              ownerId: root.id,
              mode: "execution",
              dependsOn: [],
              position: { x: 0, y: 0 },
              config: {
                prompt: "Review",
                inputRefs: [],
                outputKey: "review",
                outputLabel: "Review",
                producesDeliverable: true,
                tools: "",
                tokens: 0,
                model: "model-a",
              },
            },
          ],
          baseVersionNumber: null,
          lastConfirmedVersionNumber: null,
          lastConfirmedRevision: null,
        };
        await store.createDraft(draft, undefined);
        await store.appendVersion({
          ...draft,
          workflowId: draft.id,
          versionNumber: 1,
          teamGraph: store.context().teamGraph,
          confirmedAt: "2026-11-29T00:00:00Z",
          confirmedBy: "test",
        });
        expect((await send(handler, "GET", `${path}/impact`)).status).toBe(401);
        const response = await send(handler, "GET", `${path}/impact`, admin);
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
          workflows: [
            {
              id: "workflow-a",
              name: "Candidate review",
              projectId: "project-A",
              nodeIds: [root.id],
            },
          ],
        });
        const impactUrl = "/api/workbench/configuration-impact?instanceId=pi-work";
        expect((await send(handler, "GET", impactUrl)).status).toBe(401);
        expect(
          (await send(handler, "GET", "/api/workbench/configuration-impact", admin)).status,
        ).toBe(400);
        expect((await send(handler, "GET", `${impactUrl}&modelId=`, admin)).status).toBe(400);
        const impact = await send(handler, "GET", impactUrl, admin);
        expect(impact.status).toBe(200);
        expect(await impact.json()).toMatchObject({
          nodes: [{ id: root.id, teamId: "team-A" }],
          workflows: [{ id: "workflow-a" }],
        });
        expect(
          await (await send(handler, "GET", `${impactUrl}&modelId=model-a`, admin)).json(),
        ).toMatchObject({ workflows: [{ id: "workflow-a" }] });
        expect(
          await (await send(handler, "GET", `${impactUrl}&modelId=model-b`, admin)).json(),
        ).toMatchObject({ workflows: [] });
        expect(
          await (
            await send(
              handler,
              "GET",
              "/api/workbench/configuration-impact?instanceId=other",
              admin,
            )
          ).json(),
        ).toEqual({ nodes: [], workflows: [] });
        const graph = store.context().teamGraph;
        const graphRoot = graph.nodes[0]!;
        await store.appendVersion({
          ...draft,
          workflowId: draft.id,
          versionNumber: 2,
          teamGraph: {
            ...graph,
            nodes: [
              {
                ...graphRoot,
                reviewRules: [{ reviewerNodeId: "retired-reviewer", taskTypeKeywords: ["review"] }],
              },
              {
                ...graphRoot,
                id: "retired-reviewer",
                name: "Retired reviewer",
                parents: [root.id],
                binding: { kind: "agent", instanceId: "pi-retired", agentName: "Pi retired" },
                reviewRules: [],
              },
            ],
          },
          confirmedAt: "2026-11-29T01:00:00Z",
          confirmedBy: "test",
        });
        expect(
          await (
            await send(
              handler,
              "GET",
              "/api/workbench/configuration-impact?instanceId=pi-retired",
              admin,
            )
          ).json(),
        ).toMatchObject({
          nodes: [],
          workflows: [{ id: draft.id, nodeIds: ["retired-reviewer"] }],
        });
        expect(await store.getDraft("workflow-a")).toEqual(draft);
      } finally {
        db.close();
      }
    }),
);

it.effect("publishes immutable revisions and team edits atomically, taking the actor from T3", () =>
  withServer(async (handler, databasePath) => {
    const admin = await signIn(handler);
    const firstRead = await withContendedWrite(
      databasePath(),
      "CREATE TABLE IF NOT EXISTS workbench_organization_revisions",
      () => send(handler, "GET", path, admin),
    );
    expect(firstRead.status).toBe(200);
    const initial = (await firstRead.json()) as {
      organization: unknown;
    };
    const first = {
      expectedRevision: 0,
      team: { name: "  Recruiting  ", description: "Talent" },
      organization: initial.organization,
      actor: "forged-admin",
    };
    const created = await withContendedWrite(databasePath(), "BEGIN IMMEDIATE", () =>
      send(handler, "PUT", path, admin, first),
    );
    expect(created.status).toBe(200);
    const second = {
      ...first,
      expectedRevision: 1,
      team: { name: "Development", description: "People" },
    };
    expect(await (await send(handler, "PUT", path, admin, second)).json()).toEqual({ revision: 2 });
    expect(await (await send(handler, "GET", path, admin)).json()).toEqual({
      revision: 2,
      team: second.team,
      organization: initial.organization,
    });
    const stale = await send(handler, "PUT", path, admin, first);
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({
      error: { code: "revision_conflict", expectedRevision: 0, currentRevision: 2 },
    });
    const db = new NodeSqlite.DatabaseSync(databasePath(), { readOnly: true });
    try {
      const rows = db
        .prepare(
          "SELECT revision, snapshot, saved_by FROM workbench_organization_revisions ORDER BY revision",
        )
        .all() as { revision: number; snapshot: string; saved_by: string }[];
      expect(rows).toHaveLength(2);
      expect(JSON.parse(rows[0]!.snapshot)).toEqual({
        team: { name: "Recruiting", description: "Talent" },
        organization: initial.organization,
      });
      const session = db
        .prepare("SELECT subject FROM auth_sessions WHERE subject != 'forged-admin' LIMIT 1")
        .get() as { subject: string };
      expect(rows.map((row) => row.saved_by)).toEqual([session.subject, session.subject]);
      expect(
        db
          .prepare("SELECT name, description, updated_by FROM workbench_teams WHERE id = 'team-A'")
          .get(),
      ).toEqual({ ...second.team, updated_by: session.subject });
      expect(
        db
          .prepare(
            "SELECT team_id, name, work_directory FROM workbench_projects WHERE id = 'project-A'",
          )
          .get(),
      ).toEqual({ team_id: "team-A", name: "Recruiting project", work_directory: null });
    } finally {
      db.close();
    }
  }),
);

it.effect("saves a role prompt on the latest organization and reports same-field conflicts", () =>
  withServer(async (handler, databasePath) => {
    const admin = await signIn(handler);
    const initial = (await (await send(handler, "GET", path, admin)).json()) as StoredOrganization;
    const [root] = initial.organization.nodes;
    const team = { name: "Updated HR", description: "Published separately" };
    const organization = {
      ...initial.organization,
      nodes: [{ ...root!, responsibility: "Published duty" }],
    };
    expect(
      (await send(handler, "PUT", path, admin, { expectedRevision: 0, team, organization })).status,
    ).toBe(200);
    const promptPath = `${path}/nodes/${encodeURIComponent(root!.id)}/prompt`;
    const update = { requestId: "prompt-1", expectedRevision: 0, prompt: "## Saved prompt" };
    const db = new NodeSqlite.DatabaseSync(databasePath());
    try {
      db.exec(`CREATE TRIGGER reject_prompt_receipt BEFORE INSERT ON workbench_role_prompt_receipts
        BEGIN SELECT RAISE(ABORT, 'test receipt failure'); END`);
      expect((await send(handler, "PUT", promptPath, admin, update)).status).toBe(500);
      expect(await (await send(handler, "GET", path, admin)).json()).toEqual({
        revision: 1,
        team,
        organization,
      });
      db.exec("DROP TRIGGER reject_prompt_receipt");
    } finally {
      db.close();
    }
    const saved = await send(handler, "PUT", promptPath, admin, update);
    expect(saved.status).toBe(200);
    const expected = {
      revision: 2,
      team,
      organization: {
        ...organization,
        nodes: [{ ...organization.nodes[0]!, prompt: update.prompt }],
      },
    };
    expect(await saved.json()).toEqual(expected);
    expect(await (await send(handler, "PUT", promptPath, admin, update)).json()).toEqual(expected);
    const reused = await send(handler, "PUT", promptPath, admin, {
      ...update,
      prompt: "Different content",
    });
    expect(reused.status).toBe(409);
    expect(await reused.json()).toMatchObject({ error: { code: "request_conflict" } });
    const stale = await send(handler, "PUT", promptPath, admin, {
      ...update,
      requestId: "prompt-2",
      prompt: "Local draft",
    });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({
      error: { code: "prompt_conflict", currentRevision: 2, currentPrompt: update.prompt },
    });
    expect(await (await send(handler, "GET", path, admin)).json()).toEqual(expected);
  }),
);

it.effect("keeps saved assignments when the standalone editor saves an unrelated team edit", () =>
  withServer(async (handler) => {
    const cookie = await signIn(handler);
    const read = async () => {
      const response = await send(handler, "GET", path, cookie);
      expect(response.status).toBe(200);
      return (await response.json()) as OrganizationRead;
    };
    const initial = await read();
    const root = {
      ...initial.organization.nodes[0]!,
      assignee: { kind: "person" as const, personId: "saved-lead" },
      reviewRules: [{ id: "quality", taskType: "*", reviewerNodeId: "editor", required: true }],
    };
    const organization = {
      ...initial.organization,
      nodes: [
        root,
        {
          ...root,
          id: "editor",
          name: "Editor",
          parentIds: [root.id],
          assignee: { kind: "person" as const, personId: "saved-editor" },
          reviewRules: [],
        },
      ],
    };
    const publish = async (body: unknown) => {
      const response = await send(handler, "PUT", path, cookie, body);
      expect(response.status, await response.text()).toBe(200);
    };
    await publish({ expectedRevision: initial.revision, team: initial.team, organization });
    const editor = await read();
    const team = { ...editor.team, description: "Updated team description" };
    await publish({ expectedRevision: editor.revision, team, organization: editor.organization });
    expect(editor).toEqual({
      revision: 1,
      team: initial.team,
      organization,
      defaultReviewerId: "local-reviewer",
    });
    expect(await read()).toEqual({
      revision: 2,
      team,
      organization,
      defaultReviewerId: "local-reviewer",
    });
  }, "local-reviewer"),
);

it.effect("saves and withdraws durable role memory within its team and role", () =>
  withServer(async (handler, databasePath) => {
    const admin = await signIn(handler);
    const initial = (await (await send(handler, "GET", path, admin)).json()) as StoredOrganization;
    const root = initial.organization.nodes[0]!;
    const memoryPath = `${path}/nodes/${encodeURIComponent(root.id)}/memory`;
    const readMemory = (url = memoryPath) => send(handler, "GET", url, admin);
    const writeMemory = (input: unknown) => send(handler, "PUT", memoryPath, admin, input);
    const empty = await readMemory();
    expect(empty.status).toBe(200);
    expect(await empty.json()).toEqual({ current: null });

    using db = new NodeSqlite.DatabaseSync(databasePath());
    db.exec(`INSERT INTO workbench_teams VALUES
      ('team-B', 'request-B', 'Other team', NULL, '2026-11-27', '2026-11-27', 'creator', 'creator')`);
    const organization = {
      ...initial.organization,
      nodes: [
        { ...root, name: "Renamed lead", prompt: "Lead prompt" },
        { ...root, id: "other-role", name: "Other role", parentIds: [root.id] },
      ],
    };
    const publish = { expectedRevision: 0, team: initial.team, organization };
    expect((await send(handler, "PUT", path, admin, publish)).status).toBe(200);
    const otherTeam = path.replace("team-A", "team-B");
    expect((await send(handler, "PUT", otherTeam, admin, publish)).status).toBe(200);

    const update = {
      requestId: "memory-save",
      expectedRevision: 0,
      content: "## Review the evidence",
    };
    db.exec(`CREATE TRIGGER reject_memory_revision BEFORE INSERT ON workbench_role_memory_revisions
      BEGIN SELECT RAISE(ABORT, 'test memory write failure'); END`);
    expect((await writeMemory(update)).status).toBe(500);
    expect(await (await readMemory()).json()).toEqual({ current: null });
    expect(await (await send(handler, "GET", path, admin)).json()).toMatchObject({ revision: 1 });
    db.exec("DROP TRIGGER reject_memory_revision");

    const saved = await writeMemory(update);
    expect(saved.status).toBe(200);
    const receipt = (await saved.json()) as typeof SavedRoleMemory.Type;
    expect(receipt).toMatchObject({
      stored: { revision: 2, organization },
      memory: {
        current: {
          revision: 1,
          organizationRevision: 2,
          content: update.content,
          source: { kind: "manual", actor: expect.any(String) },
          withdrawsRevision: null,
        },
      },
    });
    expect(await (await readMemory()).json()).toEqual(receipt.memory);
    expect(await (await readMemory(memoryPath.replace("team-A", "team-B"))).json()).toEqual({
      current: null,
    });
    expect(await (await readMemory(`${path}/nodes/other-role/memory`)).json()).toEqual({
      current: null,
    });
    expect(await (await writeMemory(update)).json()).toEqual(receipt);
    const reused = await writeMemory({ ...update, content: "Different content" });
    expect(reused.status).toBe(409);
    expect(await reused.json()).toMatchObject({ error: { code: "request_conflict" } });
    const stale = await writeMemory({ ...update, requestId: "stale", content: "My draft" });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({
      error: { code: "memory_conflict", currentRevision: 1, currentMemory: update.content },
    });

    const renamed = {
      ...organization,
      nodes: [{ ...organization.nodes[0]!, name: "Research lead" }, organization.nodes[1]!],
    };
    expect(
      (
        await send(handler, "PUT", path, admin, {
          ...publish,
          expectedRevision: 2,
          organization: renamed,
        })
      ).status,
    ).toBe(200);
    expect(await (await readMemory()).json()).toEqual(receipt.memory);

    const withdraw = { requestId: "memory-withdraw", expectedRevision: 1, content: null };
    const withdrawn = await writeMemory(withdraw);
    expect(withdrawn.status).toBe(200);
    const withdrawal = (await withdrawn.json()) as typeof SavedRoleMemory.Type;
    expect(withdrawal).toMatchObject({
      stored: { revision: 4, organization: renamed },
      memory: {
        current: { revision: 2, organizationRevision: 4, content: null, withdrawsRevision: 1 },
      },
    });
    expect(await (await writeMemory(withdraw)).json()).toEqual(withdrawal);
    expect(await (await writeMemory(update)).json()).toEqual(receipt);
    expect(await (await readMemory()).json()).toEqual(withdrawal.memory);
    expect(await (await readMemory(`${memoryPath}?beforeRevision=2`)).json()).toEqual({
      revisions: [receipt.memory.current],
      nextCursor: null,
    });
    expect(await (await send(handler, "GET", path, admin)).json()).toEqual({
      revision: 4,
      team: initial.team,
      organization: renamed,
    });
    const removedRolePath = `${path}/nodes/other-role/memory`;
    expect(
      (
        await send(handler, "PUT", removedRolePath, admin, {
          ...update,
          requestId: "other-role-memory",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await send(handler, "PUT", path, admin, {
          ...publish,
          expectedRevision: 5,
          organization: { ...renamed, nodes: [renamed.nodes[0]!] },
        })
      ).status,
    ).toBe(200);
    expect((await readMemory(removedRolePath)).status).toBe(404);
    const historical = await readMemory(`${path}?revision=5`);
    expect(historical.status).toBe(200);
    expect(decodeRevisionDetails(await historical.json())).toMatchObject({
      revision: 5,
      memoryChanges: [{ nodeId: "other-role", revision: 1, content: update.content }],
    });
    expect((await readMemory(`${otherTeam}?revision=5`)).status).toBe(404);

    for (let revision = 3; revision <= 22; revision++) {
      expect(
        (
          await writeMemory({
            requestId: `memory-${revision}`,
            expectedRevision: revision - 1,
            content: `Memory ${revision}`,
          })
        ).status,
      ).toBe(200);
    }
    const firstPage = decodeMemoryHistory(
      await (await readMemory(`${memoryPath}?beforeRevision=22`)).json(),
    );
    expect(firstPage.revisions.map(({ revision }) => revision)).toEqual(
      Array.from({ length: 20 }, (_, index) => 21 - index),
    );
    expect(firstPage.nextCursor).toBe(2);
    expect(
      await (await readMemory(`${memoryPath}?beforeRevision=${firstPage.nextCursor}`)).json(),
    ).toEqual({
      revisions: [receipt.memory.current],
      nextCursor: null,
    });
  }),
);

it.effect("rejects malformed and invalid drafts without publishing a revision", () =>
  withServer(async (handler) => {
    const admin = await signIn(handler);
    const initial = (await (await send(handler, "GET", path, admin)).json()) as {
      organization: { rootNodeId: string; nodes: unknown[] };
    };
    const valid = {
      expectedRevision: 0,
      team: { name: "HR", description: "" },
      organization: initial.organization,
    };
    for (const body of [
      null,
      [],
      {},
      { ...valid, expectedRevision: -1 },
      { ...valid, expectedRevision: 0.5 },
      { ...valid, expectedRevision: Number.MAX_SAFE_INTEGER + 1 },
      { ...valid, organization: { rootNodeId: "root", nodes: [null] } },
      { ...valid, team: { name: 1, description: "" } },
    ]) {
      const response = await send(handler, "PUT", path, admin, body);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: "invalid_request" } });
    }
    expect(
      (
        await handler(
          new Request(`http://127.0.0.1${path}`, {
            method: "PUT",
            headers: { cookie: admin, "content-type": "application/json" },
            body: "{",
          }),
        )
      ).status,
    ).toBe(400);
    const invalid = await send(handler, "PUT", path, admin, {
      ...valid,
      organization: { ...initial.organization, rootNodeId: "missing" },
    });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({
      error: {
        code: "validation_failed",
        issues: expect.arrayContaining([expect.objectContaining({ code: "root_required" })]),
      },
    });
    expect(
      (await send(handler, "PUT", path, admin, { ...valid, team: { name: "  ", description: "" } }))
        .status,
    ).toBe(400);
    expect(await (await send(handler, "GET", path, admin)).json()).toMatchObject({
      revision: 0,
      team: { name: "HR" },
    });
    expect((await send(handler, "GET", path.replace("team-A", "unknown"), admin)).status).toBe(404);
    expect(
      (await send(handler, "PUT", path.replace("team-A", "unknown"), admin, valid)).status,
    ).toBe(404);
  }),
);

it.effect("rolls back a failed team update and lets only one concurrent revision win", () =>
  withServer(async (handler, databasePath) => {
    const admin = await signIn(handler);
    const initial = (await (await send(handler, "GET", path, admin)).json()) as {
      organization: unknown;
    };
    const input = {
      expectedRevision: 0,
      team: { name: "Recruiting", description: "Talent" },
      organization: initial.organization,
    };
    const db = new NodeSqlite.DatabaseSync(databasePath());
    try {
      db.exec(
        "CREATE TRIGGER reject_team_edit BEFORE UPDATE ON workbench_teams BEGIN SELECT RAISE(ABORT, 'test team failure'); END",
      );
      const failed = await send(handler, "PUT", path, admin, input);
      expect(failed.status).toBe(500);
      expect(await failed.json()).toEqual({
        error: { code: "internal_error", message: "The organization could not be read or saved." },
      });
      expect(await (await send(handler, "GET", path, admin)).json()).toMatchObject({
        revision: 0,
        team: { name: "HR" },
      });
      expect(
        db.prepare("SELECT COUNT(*) AS count FROM workbench_organization_revisions").get(),
      ).toEqual({ count: 0 });
      db.exec("DROP TRIGGER reject_team_edit");
      const responses = await Promise.all([
        send(handler, "PUT", path, admin, input),
        send(handler, "PUT", path, admin, {
          ...input,
          team: { ...input.team, name: "Development" },
        }),
      ]);
      expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
      expect(await (await send(handler, "GET", path, admin)).json()).toMatchObject({ revision: 1 });
      expect(
        db.prepare("SELECT COUNT(*) AS count FROM workbench_organization_revisions").get(),
      ).toEqual({ count: 1 });
    } finally {
      db.close();
    }
  }),
);

it.effect("loads and saves the browser dialog through the authenticated mounted API", () =>
  withServer(async (handler) => {
    const cookie = await signIn(handler);
    const fetcher: typeof fetch = (input, init) => {
      const request =
        input instanceof Request
          ? new Request(input, init)
          : new Request(new URL(String(input), "http://127.0.0.1"), init);
      request.headers.set("cookie", cookie);
      return handler(request);
    };
    const client = createOrganizationClient(fetcher);
    const editor = await loadOrganizationEditor("team-A", client);
    expect(editor.team).toEqual({ id: "team-A", name: "HR", description: "" });
    const input = {
      expectedRevision: editor.revision,
      team: { name: "  Recruiting  ", description: "Talent" },
      organization: editor.organization,
    };
    expect(await editor.onSave(input)).toEqual({ ok: true, revision: 1 });
    expect(await client.get("team-A")).toMatchObject({
      revision: 1,
      team: { name: "Recruiting", description: "Talent" },
    });
    expect(await editor.onSave(input)).toMatchObject({ ok: false });
    expect(input.team.name).toBe("  Recruiting  ");
    expect(await client.get("team-A")).toMatchObject({ revision: 1 });
  }),
);
