// @effect-diagnostics nodeBuiltinImport:off -- This synchronous adapter opens and reopens local project files.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { describe, expect, it } from "vite-plus/test";
import {
  createWorkflowService,
  type WorkflowServicePorts,
} from "../../../workbench-core/src/workflow/service.ts";
import { openSqliteWorkflowStore } from "./workflowStore.ts";

function fixture() {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "workflow-sqlite-"));
  const path = NodePath.join(directory, "state.sqlite");
  const connections: NodeSqlite.DatabaseSync[] = [];
  const connect = () => {
    const db = new NodeSqlite.DatabaseSync(path);
    connections.push(db);
    return db;
  };
  const db = connect();
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE workbench_teams(id TEXT PRIMARY KEY, name TEXT, description TEXT);
    CREATE TABLE workbench_projects(id TEXT PRIMARY KEY, team_id TEXT REFERENCES workbench_teams(id), name TEXT, work_directory TEXT);
    INSERT INTO workbench_teams VALUES('team','Hiring','');
    INSERT INTO workbench_projects VALUES('project','team','Hiring project',NULL),('other','team','Other',NULL);
    CREATE TABLE workbench_organization_revisions(team_id TEXT, revision INTEGER, snapshot TEXT, saved_by TEXT, PRIMARY KEY(team_id,revision));`);
  db.prepare("INSERT INTO workbench_organization_revisions VALUES('team',1,?,'owner')").run(
    JSON.stringify({
      team: { name: "Hiring", description: "" },
      organization: {
        rootNodeId: "root",
        nodes: [
          {
            id: "root",
            name: "Recruiter",
            type: "role",
            responsibility: "",
            assignee: { kind: "agent", instanceId: "codex-real" },
            parentIds: [],
            reviewRules: [],
            prompt: "",
            tools: ["read"],
            tokenLimit: 8000,
            models: ["gpt-5"],
          },
        ],
      },
    }),
  );
  let sequence = 0;
  const service = (
    connection = db,
    projectId = "project",
    overrides: Partial<WorkflowServicePorts> = {},
  ) => {
    const store = openSqliteWorkflowStore(connection, projectId);
    return createWorkflowService({
      store,
      currentTeamGraph: async () => store.context().teamGraph,
      newId: () => `wf-${++sequence}`,
      now: () => "2026-11-27T00:00:00Z",
      actor: () => "authenticated-admin",
      ...overrides,
    });
  };
  const seed = async () => {
    const instance = service();
    const draft = await instance.createDraft({
      name: "Review",
      description: "Review candidates",
      deliverable: "Report",
      memberIds: ["root"],
    });
    const saved = await instance.saveDraft({
      ...draft,
      steps: [
        {
          id: "review",
          title: "Review",
          ownerId: "root",
          mode: "execution",
          dependsOn: [],
          position: { x: 0, y: 0 },
          config: {
            prompt: "Review {position}",
            inputRefs: [{ kind: "dispatch", fieldKey: "position" }],
            outputKey: "report",
            outputLabel: "Report",
            tools: "read",
            tokens: 4000,
            model: "gpt-5",
          },
        },
      ],
      inputFields: [
        {
          key: "position",
          label: "Position",
          kind: "shortText",
          required: true,
          description: "Role",
        },
      ],
    });
    if (!saved.ok) throw new Error("seed failed");
    return saved.value;
  };
  return {
    db,
    connect,
    service,
    seed,
    cleanup: () => {
      for (const connection of connections) {
        if (connection.isOpen) connection.close();
      }
      NodeFS.rmSync(directory, { recursive: true, force: true });
    },
  };
}

describe("SQLite workflow service", () => {
  it.each([null, [], ["read"]])(
    "retains portable tool policy %j in pinned versions across organization changes",
    async (tools) => {
      const setup = fixture();
      try {
        const original = setup.db
          .prepare("SELECT snapshot FROM workbench_organization_revisions WHERE revision=1")
          .get() as { snapshot: string };
        const organization = JSON.parse(original.snapshot);
        organization.organization.nodes[0].tools = tools;
        setup.db
          .prepare("UPDATE workbench_organization_revisions SET snapshot=? WHERE revision=1")
          .run(JSON.stringify(organization));
        const service = setup.service();
        const draft = await setup.seed();
        draft.steps[0]!.config.tools = tools === null ? "" : tools.length ? "read" : "无工具";
        expect((await service.confirmDraft(draft.id, draft.revision, draft)).ok).toBe(true);
        const pinned = await service.listHistory(draft.id);
        expect(pinned[0]?.teamGraph?.nodes[0]).toMatchObject({
          type: "role",
          allowedTools: tools,
          tools: tools === null ? "" : tools.length ? "read" : "无工具",
        });
        organization.organization.nodes[0].tools = tools === null ? [] : null;
        setup.db
          .prepare("INSERT INTO workbench_organization_revisions VALUES('team',2,?,'owner')")
          .run(JSON.stringify(organization));
        expect(await setup.service(setup.connect()).listHistory(draft.id)).toEqual(pinned);
      } finally {
        setup.cleanup();
      }
    },
  );

  it("bounds history pages before decoding snapshots and retains explicit access to older versions", async () => {
    const setup = fixture();
    try {
      const service = setup.service();
      let draft = await setup.seed();
      for (let number = 1; number <= 23; number++) {
        expect(
          (
            await service.confirmDraft(draft.id, draft.revision, {
              ...draft,
              name: `Revision ${number}`,
            })
          ).ok,
        ).toBe(true);
        draft = (await service.loadDraft(draft.id))!;
      }
      const page = await service.listHistory(draft.id);
      expect(page.map((record) => record.versionNumber)).toEqual(
        Array.from({ length: 20 }, (_, index) => index + 4),
      );
      expect(
        (await service.listHistory(draft.id, page[0]!.versionNumber)).map(
          (record) => record.versionNumber,
        ),
      ).toEqual([1, 2, 3]);
      expect(
        (await openSqliteWorkflowStore(setup.db, "project").getVersion(draft.id, 1))?.name,
      ).toBe("Revision 1");
      const store = openSqliteWorkflowStore(setup.db, "project");
      const first = (await store.getVersion(draft.id, 1))!;
      await store.appendVersion({
        ...first,
        versionNumber: 24,
        versionId: `${draft.id}/v24`,
        draftRevision: 999,
        description: "x".repeat(1024 * 1024),
      });
      await expect(service.listHistory(draft.id)).rejects.toMatchObject({
        _tag: "WorkflowHistoryTooLarge",
      });
      expect((await store.getVersion(draft.id, 24))?.description.length).toBe(1024 * 1024);
    } finally {
      setup.cleanup();
    }
  });
  it("opens a project before its organization has been saved", async () => {
    const setup = fixture();
    try {
      setup.db.exec("DROP TABLE workbench_organization_revisions");
      const store = openSqliteWorkflowStore(setup.db, "project");
      expect(store.context()).toMatchObject({
        project: { id: "project", teamId: "team" },
        teamGraph: { teamName: "Hiring", revision: 0, nodes: [] },
      });
      const draft = await setup.service().createDraft({ name: "Incomplete" }, "before-org");
      expect(await setup.service().loadDraft(draft.id)).toEqual(draft);
      expect(await setup.service().confirmDraft(draft.id, draft.revision)).toMatchObject({
        ok: false,
        problems: expect.arrayContaining([
          {
            code: "organization.required",
            target: { kind: "workflow" },
            message: expect.any(String),
          },
        ]),
      });
    } finally {
      setup.cleanup();
    }
  });
  it("rolls back the appended version when marking the draft confirmed fails", async () => {
    const setup = fixture();
    try {
      const draft = await setup.seed();
      setup.db.exec(
        `CREATE TRIGGER fail_confirm BEFORE UPDATE ON workbench_workflow_drafts WHEN json_extract(NEW.snapshot,'$.status')='confirmed' BEGIN SELECT RAISE(ABORT,'injected write failure'); END;`,
      );
      await expect(setup.service().confirmDraft(draft.id, draft.revision)).rejects.toThrow();
      const reopened = setup.service(setup.connect());
      expect(await reopened.listHistory(draft.id)).toEqual([]);
      expect(await reopened.loadDraft(draft.id)).toEqual(draft);
      setup.db.exec("DROP TRIGGER fail_confirm");
      expect(await reopened.confirmDraft(draft.id, draft.revision)).toMatchObject({
        ok: true,
        value: { versionNumber: 1 },
      });
    } finally {
      setup.cleanup();
    }
  });

  it("does not overwrite a concurrent save after structured generation finishes", async () => {
    const setup = fixture();
    try {
      const draft = await setup.seed();
      const started = Promise.withResolvers<void>();
      const completion = Promise.withResolvers<unknown>();
      const generating = setup
        .service(setup.db, "project", {
          generator: {
            generate: async () => {
              started.resolve();
              return completion.promise;
            },
          },
        })
        .generateSteps(draft.id, draft.revision);
      await started.promise;
      expect(
        await setup.service(setup.connect()).saveDraft({ ...draft, name: "concurrent edit" }),
      ).toMatchObject({ ok: true });
      completion.resolve(draft.steps);
      expect(await generating).toMatchObject({
        ok: false,
        problems: [{ code: "draft.revision.conflict" }],
      });
      expect(await setup.service().loadDraft(draft.id)).toMatchObject({ name: "concurrent edit" });
    } finally {
      setup.cleanup();
    }
  });

  it("checks the organization revision inside the confirmation transaction", async () => {
    const setup = fixture();
    try {
      const draft = await setup.seed();
      const store = openSqliteWorkflowStore(setup.db, "project");
      const service = setup.service(setup.db, "project", {
        currentTeamGraph: async () => {
          const graph = store.context().teamGraph;
          setup.db.exec(
            "INSERT INTO workbench_organization_revisions SELECT team_id,2,snapshot,saved_by FROM workbench_organization_revisions WHERE revision=1",
          );
          return graph;
        },
      });
      expect(await service.confirmDraft(draft.id, draft.revision)).toMatchObject({
        ok: false,
        problems: [{ code: "organization.revision.conflict" }],
      });
      expect(await setup.service().listHistory(draft.id)).toHaveLength(0);
    } finally {
      setup.cleanup();
    }
  });

  it("durably scopes creation receipts to a project", async () => {
    const setup = fixture();
    try {
      const drafts = await Promise.all([
        setup.service().createDraft({ name: "first" }, "retry"),
        setup.service(setup.connect()).createDraft({ name: "retry" }, "retry"),
      ]);
      expect(drafts[0]!.id).toBe(drafts[1]!.id);
      expect((await setup.service(setup.connect()).createDraft({}, "retry")).id).toBe(
        drafts[0]!.id,
      );
      expect((await setup.service(setup.connect(), "other").createDraft({}, "retry")).id).not.toBe(
        drafts[0]!.id,
      );
    } finally {
      setup.cleanup();
    }
  });

  it("confirms once across connections and replays the exact submitted version after reopen", async () => {
    const setup = fixture();
    try {
      const draft = await setup.seed();
      const results = await Promise.all([
        setup.service().confirmDraft(draft.id, draft.revision, draft),
        setup.service(setup.connect()).confirmDraft(draft.id, draft.revision, draft),
      ]);
      expect(results.every((result) => result.ok)).toBe(true);
      expect(results[0]).toEqual(results[1]);
      const reopened = setup.service(setup.connect());
      expect(await reopened.confirmDraft(draft.id, draft.revision, draft)).toEqual(results[0]);
      expect(await reopened.listHistory(draft.id)).toHaveLength(1);
      expect(await reopened.saveDraft(draft)).toMatchObject({ ok: false });
      const version = (await reopened.listHistory(draft.id))[0]!;
      version.steps[0]!.config.prompt = "mutated";
      expect((await reopened.listHistory(draft.id))[0]!.steps[0]!.config.prompt).toBe(
        "Review {position}",
      );
      expect(
        await reopened.confirmDraft(draft.id, draft.revision, { ...draft, name: "changed retry" }),
      ).toMatchObject({ ok: false });
    } finally {
      setup.cleanup();
    }
  });

  it("arbitrates saves across connections, recovers after reopen, and hides other projects", async () => {
    const setup = fixture();
    try {
      const draft = await setup.seed();
      const results = await Promise.all([
        setup.service().saveDraft({ ...draft, name: "winner A" }),
        setup.service(setup.connect()).saveDraft({ ...draft, name: "winner B" }),
      ]);
      expect(results.filter((result) => result.ok)).toHaveLength(1);
      setup.db.close();
      expect(await setup.service(setup.connect()).loadDraft(draft.id)).toMatchObject({
        revision: 3,
      });
      expect(await setup.service(setup.connect(), "other").loadDraft(draft.id)).toBeNull();
    } finally {
      setup.cleanup();
    }
  });
});
