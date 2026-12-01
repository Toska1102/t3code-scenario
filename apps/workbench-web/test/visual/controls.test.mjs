import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";
import { boards } from "./boards.mjs";
import { createWorkflowService } from "../../../../packages/workbench-core/src/workflow/service.ts";
import { createMemoryWorkflowStore } from "../../../../packages/workbench-core/src/workflow/store.ts";
import { AgentConnections } from "../../../../packages/workbench-core/src/agents/application/AgentConnections.ts";
import { boardOrganization } from "../../../../packages/workbench-core/src/teams/organization/organization.fixture.ts";
import { createOrganizationService } from "../../../../packages/workbench-core/src/teams/organization/SaveOrganization.ts";
import { createNativeFixtures } from "./nativeFixtures.ts";

NodeTest.test("manifest covers exactly the ten exports, including three provider states", () => {
  NodeAssert.equal(boards.length, 10);
  NodeAssert.equal(new Set(boards.map((board) => board.id)).size, 10);
  NodeAssert.deepEqual(
    boards.filter((board) => board.provider).map((board) => board.provider),
    ["Pi", "Codex", "Claude"],
  );
  NodeAssert.ok(boards.every((board) => board.route.startsWith("#/") && board.anchors.length > 0));
});

NodeTest.test(
  "native catalogs and task redispatch resolve their real pinned workflow records",
  async () => {
    const fixture = await createNativeFixtures();
    for (const workflow of fixture.activity.workflows) {
      const draft = await fixture.workflows.loadDraft(workflow.id);
      NodeAssert.equal(draft.name, workflow.name);
      NodeAssert.equal(draft.status, workflow.state);
      const record = await fixture.store.getVersion(workflow.id, Number(workflow.version));
      NodeAssert.equal(Boolean(record), workflow.state === "confirmed");
    }
    NodeAssert.deepEqual(
      fixture.activity.workflows
        .filter((workflow) => workflow.name === fixture.version.name)
        .map(({ id, version }) => [id, version]),
      [[fixture.version.workflowId, String(fixture.version.versionNumber)]],
    );
    NodeAssert.equal(fixture.activity.tasks.length, 3);
    NodeAssert.equal(new Set(fixture.activity.tasks.map((task) => task.id)).size, 3);
    for (const task of fixture.activity.tasks) {
      NodeAssert.equal(task.workflow.id, fixture.version.workflowId);
      NodeAssert.equal(task.workflow.version, String(fixture.version.versionNumber));
      const record = await fixture.store.getVersion(
        task.workflow.id,
        Number(task.workflow.version),
      );
      NodeAssert.equal(record.workflowId, task.workflow.id);
      NodeAssert.equal(record.name, task.workflow.name);
    }
    const agents = await fixture.agents.getSnapshot();
    NodeAssert.equal(agents.instances.length, 3);
    NodeAssert.equal(agents.instances.filter((instance) => instance.isDefault).length, 1);
    NodeAssert.equal(agents.instances.find((instance) => instance.isDefault).provider, "codex");
  },
);

NodeTest.test(
  "workflow controls preserve a failed draft and report a missing generator honestly",
  async () => {
    const store = createMemoryWorkflowStore();
    const service = createWorkflowService({
      store,
      newId: () => "workflow",
      now: () => "2026-11-29T00:00:00Z",
      actor: () => "fixture",
      currentTeamGraph: async () => ({ teamId: "hr", teamName: "HR", revision: 1, nodes: [] }),
    });
    const draft = await service.createDraft({ name: "未完成的流程" });
    const confirmed = await service.confirmDraft(draft.id);
    NodeAssert.equal(confirmed.ok, false);
    NodeAssert.deepEqual(await service.loadDraft(draft.id), draft);
    const generated = await service.generateSteps(draft.id);
    NodeAssert.equal(generated.ok, false);
    NodeAssert.equal(generated.problems[0].code, "generator.unavailable");
    NodeAssert.deepEqual(await service.loadDraft(draft.id), draft);
    NodeAssert.deepEqual(await service.listHistory(draft.id), []);
  },
);

NodeTest.test(
  "Agent availability distinguishes authentication from enablement; disabling is reversible",
  async () => {
    let instances = [
      {
        instanceId: "pi",
        provider: "pi",
        displayName: "Pi",
        enabled: true,
        authState: "unauthenticated",
        isDefault: false,
        sourceLabel: "fixture",
        launch: {},
        envVars: [],
        models: [],
      },
    ];
    const service = new AgentConnections({
      store: {
        load: async () => structuredClone(instances),
        save: async (next) => {
          instances = structuredClone(next);
        },
      },
    });
    NodeAssert.equal((await service.getSnapshot()).availableCount, 0);
    await NodeAssert.rejects(service.setDefaultInstance("pi"), { code: "default_unavailable" });
    const disabled = await service.setInstanceEnabled("pi", false);
    NodeAssert.equal(disabled.impact.blocksNewDispatch, true);
    NodeAssert.equal(disabled.impact.startedStepsContinueOnSnapshot, true);
    await service.setInstanceEnabled("pi", true);
    NodeAssert.equal((await service.getSnapshot()).instances[0].enabled, true);
    NodeAssert.equal((await service.getSnapshot()).availableCount, 0);
  },
);

NodeTest.test(
  "Agent save failure preserves stored configuration and invalid environment keys are rejected",
  async () => {
    const stored = [
      {
        instanceId: "codex",
        provider: "codex",
        displayName: "Codex",
        enabled: true,
        authState: "authenticated",
        isDefault: true,
        sourceLabel: "fixture",
        launch: { executable: "codex" },
        envVars: [],
        models: [],
      },
    ];
    const service = new AgentConnections({
      store: {
        load: async () => structuredClone(stored),
        save: async () => {
          throw new Error("offline");
        },
      },
    });
    await NodeAssert.rejects(
      service.saveInstance("codex", {
        launch: {},
        envVars: [{ name: "invalid key", value: "x", secret: false }],
      }),
      { code: "invalid_env_var" },
    );
    await NodeAssert.rejects(
      service.saveInstance("codex", { launch: { executable: "custom" }, envVars: [] }),
      /offline/,
    );
    NodeAssert.equal((await service.getSnapshot()).instances[0].launch.executable, "codex");
  },
);

NodeTest.test(
  "organization save rejects stale revisions and invalid roots without overwriting state",
  async () => {
    let state = {
      revision: 1,
      team: { name: "HR 团队", description: "" },
      organization: boardOrganization(),
    };
    const service = createOrganizationService({
      repository: {
        load: async () => structuredClone(state),
        save: async (_id, expected, data) => {
          NodeAssert.equal(expected, state.revision, "stale revision");
          state = { ...structuredClone(data), revision: state.revision + 1 };
          return { revision: state.revision };
        },
      },
    });
    const original = structuredClone(state);
    await NodeAssert.rejects(
      service.saveOrganization({
        teamId: "hr",
        expectedRevision: 0,
        team: state.team,
        organization: state.organization,
      }),
      /stale revision/,
    );
    await NodeAssert.rejects(
      service.saveOrganization({
        teamId: "hr",
        expectedRevision: 1,
        team: state.team,
        organization: { ...state.organization, rootNodeId: "missing" },
      }),
    );
    NodeAssert.deepEqual(state, original);
  },
);
