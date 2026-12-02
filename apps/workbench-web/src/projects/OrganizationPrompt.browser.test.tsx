import type {
  RoleMemoryRevision,
  StoredOrganization,
} from "@t3tools/contracts/workbenchOrganization";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../test/render";
import { ProductApp } from "./ProductApp";

it("edits and saves one role prompt while keeping organization drafts and keyboard focus", async () => {
  await page.viewport(1440, 1000);
  window.history.replaceState({}, "", "/workbench#/");
  const team = { id: "team-a", name: "研究团队", description: "Published description" };
  const organizationPath = `/api/workbench/teams/${team.id}/organization`;
  let stored: StoredOrganization = {
    revision: 3,
    team,
    organization: {
      rootNodeId: "root",
      nodes: [
        {
          id: "root",
          name: "Research lead",
          type: "role",
          responsibility: "Published duty",
          assignee: null,
          parentIds: [],
          reviewRules: [],
          prompt: "## Published prompt",
          tools: null,
          tokenLimit: null,
          models: [],
        },
      ],
    },
  };
  const latestResponse = Promise.withResolvers<Response>();
  let holdLatest = false;
  using _transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    switch (String(input)) {
      case "/api/workbench/teams":
        return Response.json({ teams: [team] });
      case "/api/workbench/projects":
        return Response.json({ projects: [] });
      case "/api/workbench/summary":
        return Response.json({ teams: 1, projects: 0, tasks: 0 });
      case organizationPath: {
        if (init?.method !== "PUT") {
          return holdLatest ? latestResponse.promise : Response.json(stored);
        }
        const payload = JSON.parse(String(init.body));
        if (payload.expectedRevision === 3) {
          return Response.json(
            { error: { code: "revision_conflict", message: "Team conflict", currentRevision: 4 } },
            { status: 409 },
          );
        }
        expect(payload.expectedRevision).toBe(8);
        stored = { ...stored, ...payload, revision: 9 };
        return Response.json({ revision: stored.revision });
      }
      case `${organizationPath}/nodes/root/memory`:
        return Response.json({ current: null });
      case `${organizationPath}/nodes/root/prompt`: {
        expect(init?.method).toBe("PUT");
        const payload = JSON.parse(String(init?.body));
        const expectedRevision = stored.revision;
        if (payload.expectedRevision !== expectedRevision) {
          return Response.json(
            {
              error: {
                code: "prompt_conflict",
                message: "Prompt conflict",
                currentRevision: stored.revision,
                currentPrompt: stored.organization.nodes[0]!.prompt,
              },
            },
            { status: 409 },
          );
        }
        expect(payload).toEqual({
          requestId: expect.any(String),
          expectedRevision,
          prompt:
            stored.revision === 4
              ? "## Updated prompt\n\n**Exact text**"
              : stored.revision === 5
                ? "## Saved again"
                : "Conflicting draft",
        });
        stored = {
          ...stored,
          revision: stored.revision + 1,
          organization: {
            ...stored.organization,
            nodes: [{ ...stored.organization.nodes[0]!, prompt: payload.prompt }],
          },
        };
        return Response.json(stored);
      }
    }
    throw new Error(`Unexpected request ${init?.method ?? "GET"} ${input}`);
  });
  await using screen = await render(
    <ProductApp
      mounts={{ loadOrganizationReferences: async () => ({ people: [], agentInstances: [] }) }}
    />,
  );
  await userEvent.click(screen.getByRole("button", { name: "组织架构" }));
  const organization = screen.getByRole("dialog", { name: "组织架构" });
  const node = organization.getByRole("button", { name: /Research lead/ });
  await expect.element(node).toBeVisible();
  (node.element() as HTMLButtonElement).focus();
  await userEvent.keyboard("{Enter}");
  const duty = organization.getByRole("textbox", { name: "职责", exact: true });
  await userEvent.fill(duty, "Unpublished duty");
  const openPrompt = organization.getByRole("button", { name: "打开岗位提示词" });
  await userEvent.click(openPrompt);
  const prompt = screen.getByRole("dialog", { name: "岗位提示词" });
  await expect.element(prompt.getByRole("heading", { name: "Published prompt" })).toBeVisible();
  await userEvent.click(prompt.getByRole("button", { name: "全屏" }));
  const bounds = prompt.element().getBoundingClientRect();
  expect(bounds.width).toBe(window.innerWidth);
  expect(bounds.height).toBe(window.innerHeight);
  await userEvent.click(prompt.getByRole("button", { name: "编辑", exact: true }));
  const editor = prompt.getByRole("textbox", { name: "岗位提示词" });
  await expect.element(editor).toHaveFocus();
  await expect.element(editor).toHaveValue("## Published prompt");
  await userEvent.fill(editor, "abandoned edit");
  await userEvent.keyboard("{Escape}");
  await expect.element(prompt).not.toBeInTheDocument();
  await expect.element(openPrompt).toHaveFocus();
  stored = {
    ...stored,
    revision: 4,
    organization: {
      ...stored.organization,
      nodes: [{ ...stored.organization.nodes[0]!, responsibility: "Remote duty" }],
    },
  };
  await userEvent.click(organization.getByRole("button", { name: "保存团队" }));
  holdLatest = true;
  await userEvent.click(organization.getByRole("button", { name: "读取最新修订" }));
  await expect.element(organization.getByRole("button", { name: "加载中…" })).toBeDisabled();
  await expect.element(openPrompt).toBeDisabled();
  holdLatest = false;
  latestResponse.resolve(Response.json(stored));
  await expect.element(openPrompt).toBeEnabled();
  await userEvent.click(openPrompt);
  await userEvent.click(prompt.getByRole("button", { name: "编辑", exact: true }));
  await expect.element(editor).toHaveValue("## Published prompt");
  await userEvent.fill(editor, "## Updated prompt\n\n**Exact text**");
  await userEvent.click(prompt.getByRole("button", { name: "保存", exact: true }));
  await expect.element(prompt.getByRole("heading", { name: "Updated prompt" })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(duty).toHaveValue("Unpublished duty");
  expect(stored.organization.nodes[0]!.responsibility).toBe("Remote duty");
  await userEvent.click(organization.getByRole("button", { name: "添加节点" }));
  const initialPrompt = organization.getByRole("textbox", { name: "初始岗位提示词" });
  await userEvent.fill(initialPrompt, "## New role prompt");
  await expect.element(openPrompt).not.toBeInTheDocument();
  expect(stored.organization.nodes).toHaveLength(1);
  await userEvent.click(node);
  await userEvent.click(openPrompt);
  await expect.element(prompt.getByRole("heading", { name: "Updated prompt" })).toBeVisible();
  await userEvent.click(prompt.getByRole("button", { name: "编辑", exact: true }));
  await userEvent.fill(editor, "## Saved again");
  await userEvent.click(prompt.getByRole("button", { name: "保存", exact: true }));
  await expect.element(prompt.getByRole("heading", { name: "Saved again" })).toBeVisible();
  expect(stored.revision).toBe(6);
  expect(stored.organization.nodes).toHaveLength(1);
  await userEvent.keyboard("{Escape}");
  await expect.element(duty).toHaveValue("Unpublished duty");
  await userEvent.click(openPrompt);
  stored = {
    ...stored,
    revision: 7,
    organization: {
      ...stored.organization,
      nodes: [{ ...stored.organization.nodes[0]!, prompt: "Remote prompt" }],
    },
  };
  await userEvent.click(prompt.getByRole("button", { name: "编辑", exact: true }));
  await userEvent.fill(editor, "Conflicting draft");
  await userEvent.click(prompt.getByRole("button", { name: "保存", exact: true }));
  const conflict = prompt.getByRole("alert");
  await expect.element(conflict).toBeVisible();
  expect(conflict.element().textContent).toContain("岗位提示词已被其他保存修改");
  await expect.element(editor).toHaveValue("Conflicting draft");
  await expect.element(prompt.getByText("Remote prompt", { exact: true })).toBeVisible();
  await userEvent.click(prompt.getByRole("button", { name: "基于最新修订继续编辑" }));
  await userEvent.click(prompt.getByRole("button", { name: "保存", exact: true }));
  await expect.element(prompt.getByRole("button", { name: "编辑", exact: true })).toBeVisible();
  await expect.element(prompt.getByText("Conflicting draft", { exact: true })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await userEvent.keyboard("{Escape}");
  await expect
    .element(organization.getByRole("alertdialog", { name: "未保存的修改" }))
    .toBeVisible();
  await userEvent.click(organization.getByRole("button", { name: "继续编辑" }));
  await expect.element(duty).toHaveValue("Unpublished duty");
  await userEvent.click(organization.getByRole("button", { name: /新岗位/ }));
  expect(stored.organization.nodes[0]!.responsibility).toBe("Remote duty");
  await userEvent.click(organization.getByRole("button", { name: "冲突处采用最新修改" }));
  await expect.element(initialPrompt).toHaveValue("## New role prompt");
  await userEvent.click(node);
  await userEvent.click(openPrompt);
  await expect.element(prompt.getByText("Conflicting draft", { exact: true })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await userEvent.click(organization.getByRole("button", { name: "保存团队" }));
  await expect.element(organization).not.toBeInTheDocument();
  expect(stored.organization.nodes).toEqual([
    expect.objectContaining({
      id: "root",
      responsibility: "Remote duty",
      prompt: "Conflicting draft",
    }),
    expect.objectContaining({ name: "新岗位", prompt: "## New role prompt" }),
  ]);
});

it("edits and withdraws role memory in fullscreen while preserving other drafts", async () => {
  await page.viewport(1440, 1000);
  window.history.replaceState({}, "", "/workbench#/");
  const team = { id: "team-a", name: "研究团队", description: "Published description" };
  const path = `/api/workbench/teams/${team.id}/organization`;
  let stored: StoredOrganization = {
    revision: 3,
    team,
    organization: {
      rootNodeId: "root",
      nodes: [
        {
          id: "root",
          name: "Research lead",
          type: "role",
          responsibility: "Published duty",
          assignee: null,
          parentIds: [],
          reviewRules: [],
          prompt: "## Published prompt",
          tools: null,
          tokenLimit: null,
          models: [],
        },
      ],
    },
  };
  const revisions: RoleMemoryRevision[] = [
    {
      revision: 1,
      organizationRevision: 3,
      content: "## Check the sources",
      source: {
        kind: "feedback",
        actor: "owner",
        id: "feedback-1",
        projectId: "project-a",
        taskId: "original-task",
      },
      withdrawsRevision: null,
    },
  ];
  let historyReads = 0;
  function reviseMemory(content: string | null) {
    const previous = revisions[0]!;
    stored = { ...stored, revision: stored.revision + 1 };
    revisions.unshift({
      revision: previous.revision + 1,
      organizationRevision: stored.revision,
      content,
      source: { kind: "manual", actor: "owner" },
      withdrawsRevision: content === null ? previous.revision : null,
    });
  }
  using _transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    switch (String(input)) {
      case "/api/workbench/teams":
        return Response.json({ teams: [team] });
      case "/api/workbench/projects":
        return Response.json({ projects: [] });
      case "/api/workbench/summary":
        return Response.json({ teams: 1, projects: 0, tasks: 0 });
      case path:
        if (init?.method === "PUT") {
          const { expectedRevision, organization } = JSON.parse(String(init.body));
          expect(expectedRevision).toBe(7);
          expect(organization.nodes[0].responsibility).toBe("Unpublished duty");
          return Response.json({ revision: 8 });
        }
        return Response.json(stored);
      case `${path}/nodes/root/memory?beforeRevision=5`:
        historyReads++;
        return Response.json({ revisions: revisions.slice(1, 3), nextCursor: 3 });
      case `${path}/nodes/root/memory?beforeRevision=3`:
        historyReads++;
        return Response.json({ revisions: revisions.slice(3), nextCursor: null });
      case `${path}/nodes/root/memory`: {
        const previous = revisions[0]!;
        if (init?.method !== "PUT") return Response.json({ current: previous });
        const { requestId, expectedRevision, content } = JSON.parse(String(init.body));
        expect(requestId).toEqual(expect.any(String));
        expect(expectedRevision).toBe(previous.revision);
        expect(content).toBe(previous.revision === 4 ? null : "## Review the evidence");
        reviseMemory(content);
        return Response.json({ stored, memory: { current: revisions[0] } });
      }
    }
    throw new Error(`Unexpected request ${init?.method ?? "GET"} ${input}`);
  });
  await using screen = await render(
    <ProductApp
      mounts={{ loadOrganizationReferences: async () => ({ people: [], agentInstances: [] }) }}
    />,
  );
  await userEvent.click(screen.getByRole("button", { name: "组织架构" }));
  const organization = screen.getByRole("dialog", { name: "组织架构" });
  await userEvent.click(organization.getByRole("button", { name: /Research lead/ }));
  const duty = organization.getByRole("textbox", { name: "职责", exact: true });
  await userEvent.fill(duty, "Unpublished duty");
  const openMemory = organization.getByRole("button", { name: "打开岗位记忆" });
  await userEvent.click(openMemory);
  const dialog = screen.getByRole("dialog", { name: "岗位记忆" });
  await expect.element(dialog.getByRole("heading", { name: "Check the sources" })).toBeVisible();
  await expect.element(dialog.getByText("用户反馈", { exact: true })).toBeVisible();
  await expect
    .element(dialog.getByRole("link", { name: "查看来源任务" }))
    .toHaveAttribute("href", "#/projects/project-a/goals/original-task");
  await userEvent.click(dialog.getByRole("button", { name: "全屏" }));
  expect(dialog.element().getBoundingClientRect().width).toBe(window.innerWidth);
  await userEvent.click(dialog.getByRole("button", { name: "编辑", exact: true }));
  const editor = dialog.getByRole("textbox", { name: "岗位记忆" });
  await expect.element(editor).toHaveValue("## Check the sources");
  await userEvent.fill(editor, "## Review the evidence");
  await userEvent.click(dialog.getByRole("button", { name: "保存", exact: true }));
  await expect.element(dialog.getByRole("heading", { name: "Review the evidence" })).toBeVisible();
  await expect.element(dialog.getByText("版本 2", { exact: true })).toBeVisible();
  expect(stored.organization.nodes[0]!.responsibility).toBe("Published duty");
  await userEvent.keyboard("{Escape}");
  await expect.element(openMemory).toHaveFocus();
  await expect.element(duty).toHaveValue("Unpublished duty");
  reviseMemory(null);
  await userEvent.click(openMemory);
  await expect.element(dialog.getByText("尚无有效岗位记忆。", { exact: true })).toBeVisible();
  await expect.element(dialog.getByText("已撤回版本 2", { exact: true })).toBeVisible();
  await expect
    .element(dialog.getByRole("button", { name: "撤回当前修订" }))
    .not.toBeInTheDocument();
  await userEvent.click(dialog.getByRole("button", { name: "编辑", exact: true }));
  await expect.element(editor).toHaveValue("");
  await userEvent.fill(editor, "## Review the evidence");
  await userEvent.click(dialog.getByRole("button", { name: "保存", exact: true }));
  await userEvent.click(dialog.getByRole("button", { name: "撤回当前修订" }));
  await expect.element(dialog.getByText("尚无有效岗位记忆。", { exact: true })).toBeVisible();
  await expect.element(dialog.getByText("已撤回版本 4", { exact: true })).toBeVisible();
  expect(historyReads).toBe(0);
  await userEvent.click(dialog.getByText("修订历史", { exact: true }));
  await expect.element(dialog.getByText("组织修订 6", { exact: true })).toBeVisible();
  expect(historyReads).toBe(1);
  await userEvent.click(dialog.getByRole("button", { name: "加载更早版本" }));
  await expect.element(dialog.getByText("组织修订 4", { exact: true })).toBeVisible();
  await expect.element(dialog.getByText("组织修订 6", { exact: true })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(duty).toHaveValue("Unpublished duty");
  await userEvent.click(organization.getByRole("button", { name: "保存团队" }));
  await expect.element(organization).not.toBeInTheDocument();
});
