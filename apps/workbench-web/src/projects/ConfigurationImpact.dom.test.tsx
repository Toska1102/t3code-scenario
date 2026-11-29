import * as NodeSqlite from "node:sqlite";
import { getByRole, within } from "@testing-library/dom";
import { act } from "react";
import { expect, it, vi } from "vite-plus/test";
import { AgentConnections } from "../../../../packages/workbench-core/src/agents/application/AgentConnections.ts";
import type { AgentInstance } from "../../../../packages/workbench-core/src/agents/domain/AgentAvailability.ts";
import { boardOrganization } from "../../../../packages/workbench-core/src/teams/organization/organization.fixture.ts";
import { createAgentConnectionRoutes } from "../../../../packages/workbench-adapters/src/http/agents/AgentConnectionRoutes.ts";
import { readConfigurationImpact } from "../../../../packages/workbench-adapters/src/sqlite/configurationImpact.ts";
import { openOrganizationRepository } from "../../../../packages/workbench-adapters/src/sqlite/organizationRepository.ts";
import { openSqliteWorkflowStore } from "../../../../packages/workbench-adapters/src/sqlite/workflowStore.ts";
import type { WorkflowDraft } from "../../../../packages/workbench-contracts/src/workflow/types.ts";
import { fillInput, renderDom } from "../../test/renderDom";
import { RevisionConflictError } from "../../../../packages/workbench-core/src/teams/organization/SaveOrganization.ts";
import { ProductApp } from "./ProductApp";

it("shows real referenced workflows from the project screens before disabling or deleting, and allows cancellation", async () => {
  Object.assign(HTMLDialogElement.prototype, {
    showModal(this: HTMLDialogElement) {
      this.open = true;
    },
    close(this: HTMLDialogElement) {
      this.open = false;
    },
  });
  const db = new NodeSqlite.DatabaseSync(":memory:");
  const team = { id: "team-a", name: "招聘团队", description: "招聘" };
  const project = { id: "project-a", name: "招聘项目", teamId: team.id, workDirectory: null };
  db.exec(`CREATE TABLE workbench_teams(id TEXT PRIMARY KEY, name TEXT, description TEXT, updated_at TEXT, updated_by TEXT);
    CREATE TABLE workbench_projects(id TEXT PRIMARY KEY, team_id TEXT, name TEXT, work_directory TEXT);
    INSERT INTO workbench_teams VALUES('team-a','招聘团队','招聘','','');
    INSERT INTO workbench_projects VALUES('project-a','team-a','招聘项目',NULL);`);
  const repository = openOrganizationRepository(db, "test");
  const base = boardOrganization();
  const recruiter = {
    ...base.nodes.find((node) => node.id === "recruit")!,
    assignee: { kind: "agent" as const, instanceId: "pi-work" },
    models: ["model-a"],
  };
  const assistant = { ...recruiter, id: "assistant", name: "招聘助理", parentIds: ["recruit"] };
  await repository.save(team.id, 0, {
    team,
    organization: { rootNodeId: "hr", nodes: [base.nodes[0]!, recruiter, assistant] },
  });
  const workflows = openSqliteWorkflowStore(db, project.id);
  const draft: WorkflowDraft = {
    id: "workflow-a",
    revision: 1,
    name: "候选人审核",
    description: "审核候选人",
    status: "draft",
    inputFields: [],
    deliverable: "审核报告",
    memberIds: ["recruit", "assistant"],
    steps: ["recruit", "assistant"].map((ownerId) => ({
      id: ownerId,
      title: "审核",
      ownerId,
      mode: "execution",
      dependsOn: [],
      position: { x: 0, y: 0 },
      config: {
        prompt: "审核",
        inputRefs: [],
        outputKey: ownerId,
        outputLabel: "报告",
        tools: "",
        tokens: 0,
        model: "model-a",
      },
    })),
    baseVersionNumber: null,
    lastConfirmedRevision: null,
    lastConfirmedVersionNumber: null,
  };
  await workflows.createDraft(draft, undefined);
  await workflows.appendVersion({
    ...draft,
    workflowId: draft.id,
    versionNumber: 1,
    teamGraph: workflows.context().teamGraph,
    confirmedAt: "2026-11-29T00:00:00Z",
    confirmedBy: "test",
  });
  let instances: AgentInstance[] = [
    {
      instanceId: "pi-work",
      provider: "pi",
      displayName: "Pi work",
      enabled: true,
      authState: "authenticated",
      isDefault: true,
      sourceLabel: "本机",
      launch: {},
      envVars: [],
      models: [
        {
          id: "model-a",
          label: "Model A",
          source: "discovered",
          verified: true,
          enabled: true,
          favorite: false,
        },
      ],
    },
  ];
  const agents = new AgentConnections({
    store: {
      load: async () => structuredClone(instances),
      save: async (next) => {
        instances = structuredClone(next);
      },
    },
  });
  const routes = createAgentConnectionRoutes(agents);
  let impactUnavailable = false;
  using _transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input), "http://localhost");
    const path = url.pathname;
    if (path === "/api/workbench/teams") return Response.json({ teams: [team] });
    if (path === "/api/workbench/projects/project-a") return Response.json(project);
    if (path === "/api/workbench/projects/project-a/activity")
      return Response.json({ tasks: [], workflows: [] });
    if (path === "/api/workbench/teams/team-a/organization/people")
      return Response.json({ people: [] });
    if (path === "/api/workbench/teams/team-a/organization") {
      if (init?.method === "PUT") {
        const body = JSON.parse(String(init.body));
        try {
          return Response.json(await repository.save(team.id, body.expectedRevision, body));
        } catch (error) {
          if (!(error instanceof RevisionConflictError)) throw error;
          return Response.json(
            { error: { code: "revision_conflict", message: error.message } },
            { status: 409 },
          );
        }
      }
      return Response.json(await repository.load(team.id));
    }
    if (path.endsWith("/organization/impact"))
      return Response.json(readConfigurationImpact(db, { teamId: team.id }));
    if (path === "/api/workbench/configuration-impact") {
      if (impactUnavailable)
        return Response.json({ error: { message: "影响读取失败" } }, { status: 503 });
      return Response.json(
        readConfigurationImpact(db, {
          instanceId: url.searchParams.get("instanceId")!,
          ...(url.searchParams.has("modelId") ? { modelId: url.searchParams.get("modelId")! } : {}),
        }),
      );
    }
    const method = init?.method ?? "GET";
    for (const route of routes) {
      const match = route.pattern.exec(path.replace(/^\/api/, ""));
      if (route.method === method && match) {
        const response = await route.handle(
          { method, path, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) },
          match.slice(1).map(decodeURIComponent),
        );
        return Response.json(response.body, { status: response.status });
      }
    }
    throw new Error(`Unexpected HTTP request ${method} ${path}`);
  });
  window.history.replaceState({}, "", "/workbench#/projects/project-a");
  try {
    await using screen = await renderDom(<ProductApp />);
    const click = async (element: HTMLElement) => act(() => element.click());
    await vi.waitFor(() =>
      expect(getByRole(screen.container, "heading", { name: project.name })).toBeTruthy(),
    );
    await click(getByRole(screen.container, "button", { name: /Agent 连接/ }));
    await vi.waitFor(() =>
      expect(getByRole(screen.container, "switch", { name: "启用 Model A" })).toBeTruthy(),
    );
    for (const label of ["启用 Model A", "启用"]) {
      const unchanged = async () => {
        const instance = (await agents.getSnapshot()).instances[0]!;
        expect(label === "启用" ? instance.enabled : instance.models[0]!.enabled).toBe(true);
      };
      await click(getByRole(screen.container, "switch", { name: label }));
      await vi.waitFor(() =>
        expect(getByRole(screen.container, "dialog", { name: "停用影响" }).textContent).toContain(
          "候选人审核",
        ),
      );
      let preview = getByRole(screen.container, "dialog", { name: "停用影响" });
      expect(preview.textContent).toContain("1 个任务工作流");
      expect(preview.textContent).toContain("招聘项目");
      await unchanged();
      await click(within(preview).getByRole("button", { name: "取消" }));
      await unchanged();
      await click(getByRole(screen.container, "switch", { name: label }));
      await vi.waitFor(() =>
        expect(getByRole(screen.container, "dialog", { name: "停用影响" })).toBeTruthy(),
      );
      preview = getByRole(screen.container, "dialog", { name: "停用影响" });
      await click(within(preview).getByRole("button", { name: "确认停用" }));
      await vi.waitFor(() =>
        expect(
          getByRole(screen.container, "switch", { name: label }).getAttribute("aria-checked"),
        ).toBe("false"),
      );
      await click(getByRole(screen.container, "switch", { name: label }));
      await vi.waitFor(() =>
        expect(
          getByRole(screen.container, "switch", { name: label }).getAttribute("aria-checked"),
        ).toBe("true"),
      );
    }
    impactUnavailable = true;
    await click(getByRole(screen.container, "switch", { name: "启用" }));
    await vi.waitFor(() => expect(getByRole(screen.container, "alert")).toBeTruthy());
    expect((await agents.getSnapshot()).instances[0]!.enabled).toBe(true);
    await click(
      within(getByRole(screen.container, "dialog", { name: "Agent 连接" })).getByRole("button", {
        name: "关闭",
      }),
    );
    const organization = getByRole(screen.container, "button", { name: "组织架构" });
    organization.focus();
    await click(organization);
    await vi.waitFor(() =>
      expect(screen.container.querySelector('[data-node-id="recruit"]')).not.toBeNull(),
    );
    await click(screen.container.querySelector<HTMLElement>('[data-node-id="recruit"]')!);
    await click(getByRole(screen.container, "button", { name: "删除" }));
    let deletion = getByRole(screen.container, "alertdialog");
    expect(deletion.textContent).toContain("影响 1 个任务工作流");
    expect(deletion.textContent).toContain("候选人审核");
    expect((await repository.load(team.id))!.organization.nodes).toHaveLength(3);
    await click(within(deletion).getByRole("button", { name: "取消" }));
    expect(screen.container.querySelector('[data-node-id="recruit"]')).not.toBeNull();
    await click(getByRole(screen.container, "button", { name: "删除" }));
    deletion = getByRole(screen.container, "alertdialog");
    const orphan = within(deletion).getByRole("checkbox");
    expect(orphan).toHaveProperty("checked", false);
    await click(orphan);
    await click(within(deletion).getByRole("button", { name: "确认删除" }));
    await fillInput(
      screen.container.querySelector<HTMLInputElement>('[aria-label="团队名称"]')!,
      "招聘运营",
    );
    const otherEditor = (await repository.load(team.id))!;
    await repository.save(team.id, otherEditor.revision, {
      ...otherEditor,
      team: { ...otherEditor.team, description: "其他管理员更新的描述" },
    });
    await click(getByRole(screen.container, "button", { name: "保存团队" }));
    await vi.waitFor(() =>
      expect(getByRole(screen.container, "button", { name: "读取最新修订" })).toBeTruthy(),
    );
    expect((await repository.load(team.id))!.organization.nodes).toHaveLength(3);
    await click(getByRole(screen.container, "button", { name: "读取最新修订" }));
    await vi.waitFor(() =>
      expect(getByRole(screen.container, "button", { name: "合并最新修订" })).toBeTruthy(),
    );
    await click(getByRole(screen.container, "button", { name: "合并最新修订" }));
    expect(getByRole(screen.container, "textbox", { name: "团队名称" })).toHaveProperty(
      "value",
      "招聘运营",
    );
    expect(getByRole(screen.container, "textbox", { name: "团队描述" })).toHaveProperty(
      "value",
      "其他管理员更新的描述",
    );
    await click(getByRole(screen.container, "button", { name: "保存团队" }));
    await vi.waitFor(async () =>
      expect((await repository.load(team.id))!.organization.nodes.map((node) => node.id)).toEqual([
        "hr",
      ]),
    );
    await vi.waitFor(() => expect(document.activeElement).toBe(organization));
    expect(await workflows.getDraft(draft.id)).toEqual(draft);
  } finally {
    db.close();
    window.history.replaceState({}, "", "/workbench");
  }
});
