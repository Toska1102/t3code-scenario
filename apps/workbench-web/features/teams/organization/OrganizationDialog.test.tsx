// @vitest-environment jsdom
import { configure, fireEvent, getByRole, within } from "@testing-library/dom";
import userEvent from "@testing-library/user-event";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { boardOrganization } from "../../../../../packages/workbench-core/src/teams/organization/organization.fixture.ts";
import { OrganizationDialog, type OrganizationDialogProps } from "./OrganizationDialog.tsx";

configure({ testIdAttribute: "data-node-id" });

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

async function renderDialog(overrides: Partial<OrganizationDialogProps> = {}) {
  const props: OrganizationDialogProps = {
    team: { id: "team-hr", name: "HR 团队", description: "负责组织发展与人力资源运营" },
    revision: 1,
    organization: boardOrganization(),
    people: [{ id: "p-1", name: "王敏" }],
    agentInstances: [
      { id: "claude-1", name: "Claude", available: true },
      { id: "codex-1", name: "Codex", available: true },
    ],
    agentSummary: { available: 2, total: 3 },
    onSave: vi.fn(async () => ({ ok: true, revision: 2 })),
    onSaveRolePrompt: vi.fn(),
    loadRoleMemory: async () => ({ current: null }),
    loadRoleMemoryHistory: async () => ({ revisions: [], nextCursor: null }),
    onSaveRoleMemory: vi.fn(),
    onClose: vi.fn(),
    ...overrides,
  };
  await act(async () => {
    root.render(<OrganizationDialog {...props} />);
  });
  return props;
}

beforeEach(() => {
  Object.assign(HTMLDialogElement.prototype, {
    showModal(this: HTMLDialogElement) {
      this.open = true;
    },
    close(this: HTMLDialogElement) {
      this.open = false;
    },
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

describe("OrganizationDialog (画板 01.02)", () => {
  it.each(["malformed rule", "简历审核 → 不存在的岗位 必审", "面试 → OD 必审；malformed rule"])(
    "blocks Save team rather than discarding an invalid rule edit: %s",
    async (text) => {
      const user = userEvent.setup();
      const organization = boardOrganization();
      organization.nodes.find((node) => node.id === "recruit")!.reviewRules = [
        { id: "existing-rule", taskType: "简历审核", reviewerNodeId: "hr", required: true },
      ];
      const props = await renderDialog({ organization });
      await user.click(getByTestIdInternal("recruit"));
      const input = getByRole(container, "textbox", { name: "评审规则" });
      await user.clear(input);
      await user.type(input, text);
      await user.tab();
      expect(within(container).getByText(/评审规则需要形如/)).toBeTruthy();
      await user.type(getByRole(container, "textbox", { name: "团队描述" }), " updated");
      await user.click(getByRole(container, "button", { name: "保存团队" }));
      expect(props.onSave).not.toHaveBeenCalled();
      expect(props.onClose).not.toHaveBeenCalled();
      expect(input).toHaveProperty("value", text);

      await user.clear(input);
      await user.type(input, "简历审核 → HR 总管 可选；面试 → OD 必审");
      await user.click(getByRole(container, "button", { name: "保存团队" }));
      expect(props.onSave).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          team: expect.objectContaining({ description: `${props.team.description} updated` }),
          organization: expect.objectContaining({
            nodes: expect.arrayContaining([
              expect.objectContaining({
                id: "recruit",
                reviewRules: [
                  expect.objectContaining({
                    taskType: "简历审核",
                    reviewerNodeId: "hr",
                    required: false,
                  }),
                  expect.objectContaining({
                    taskType: "面试",
                    reviewerNodeId: "od",
                    required: true,
                  }),
                ],
              }),
            ]),
          }),
        }),
      );
      expect(props.onClose).toHaveBeenCalledTimes(1);
    },
  );

  it("retains invalid rules across node selection and guards abandoning them", async () => {
    const user = userEvent.setup();
    const props = await renderDialog();
    await user.click(getByTestIdInternal("recruit"));
    await user.type(getByRole(container, "textbox", { name: "评审规则" }), "invalid");
    await user.click(getByTestIdInternal("od"));
    await user.click(getByRole(container, "button", { name: "保存团队" }));
    expect(props.onSave).not.toHaveBeenCalled();
    expect(getByRole(container, "textbox", { name: "评审规则" })).toHaveProperty(
      "value",
      "invalid",
    );
    await user.click(getByRole(container, "button", { name: "取消" }));
    const guard = getByRole(container, "alertdialog");
    expect(props.onClose).not.toHaveBeenCalled();
    await user.click(getByRole(guard, "button", { name: "继续编辑" }));
    expect(getByRole(container, "textbox", { name: "评审规则" })).toHaveProperty(
      "value",
      "invalid",
    );
    await user.clear(getByRole(container, "textbox", { name: "评审规则" }));
    await user.click(getByRole(container, "button", { name: "取消" }));
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it("validates current rule text even when Save team is invoked without blurring", async () => {
    const user = userEvent.setup();
    const props = await renderDialog();
    await user.click(getByTestIdInternal("recruit"));
    const input = getByRole(container, "textbox", { name: "评审规则" });
    await user.type(input, "invalid");
    await act(async () => fireEvent.click(getByRole(container, "button", { name: "保存团队" })));
    expect(props.onSave).not.toHaveBeenCalled();
    expect(input.getAttribute("aria-invalid")).toBe("true");
    await user.clear(input);
    await user.type(input, "简历审核 → HR 总管 必审");
    await act(async () => fireEvent.click(getByRole(container, "button", { name: "保存团队" })));
    expect(props.onSave).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        organization: expect.objectContaining({
          nodes: expect.arrayContaining([
            expect.objectContaining({
              id: "recruit",
              reviewRules: [
                expect.objectContaining({
                  taskType: "简历审核",
                  reviewerNodeId: "hr",
                  required: true,
                }),
              ],
            }),
          ]),
        }),
      }),
    );
  });

  it("rejects ambiguous reviewer names and saves after the ambiguity is resolved", async () => {
    const user = userEvent.setup();
    const organization = boardOrganization();
    organization.nodes.find((node) => node.id === "od")!.name = "HR 总管";
    const props = await renderDialog({ organization });
    await user.click(getByTestIdInternal("recruit"));
    await user.type(
      getByRole(container, "textbox", { name: "评审规则" }),
      "简历审核 → HR 总管 必审",
    );
    await user.click(getByRole(container, "button", { name: "保存团队" }));
    expect(props.onSave).not.toHaveBeenCalled();
    await user.click(getByTestIdInternal("od"));
    const name = getByRole(container, "textbox", { name: "名称" });
    await user.clear(name);
    await user.type(name, "OD");
    await user.click(getByRole(container, "button", { name: "保存团队" }));
    expect(props.onSave).toHaveBeenCalledTimes(1);
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it("keeps untouched rule identities and permits explicitly clearing the rules", async () => {
    const user = userEvent.setup();
    const organization = boardOrganization();
    organization.nodes.find((node) => node.id === "recruit")!.reviewRules = [
      { id: "existing-rule", taskType: "简历审核", reviewerNodeId: "hr", required: true },
    ];
    const props = await renderDialog({ organization });
    await user.click(getByTestIdInternal("recruit"));
    await user.click(getByRole(container, "textbox", { name: "评审规则" }));
    await user.tab();
    await user.click(getByRole(container, "button", { name: "取消" }));
    expect(props.onClose).toHaveBeenCalledTimes(1);
    await user.click(getByRole(container, "button", { name: "保存团队" }));
    expect(props.onSave).toHaveBeenLastCalledWith(expect.objectContaining({ organization }));
    await user.clear(getByRole(container, "textbox", { name: "评审规则" }));
    await user.click(getByRole(container, "button", { name: "保存团队" }));
    expect(props.onSave).toHaveBeenLastCalledWith(
      expect.objectContaining({
        organization: expect.objectContaining({
          nodes: expect.arrayContaining([
            expect.objectContaining({ id: "recruit", reviewRules: [] }),
          ]),
        }),
      }),
    );
  });

  it("does not export the previous rules while invalid input is pending", async () => {
    const user = userEvent.setup();
    const onExportYaml = vi.fn();
    await renderDialog({ onExportYaml });
    await user.click(getByTestIdInternal("recruit"));
    await user.type(getByRole(container, "textbox", { name: "评审规则" }), "invalid");
    await user.click(getByTestIdInternal("od"));
    await user.click(getByRole(container, "button", { name: "导出 YAML" }));
    expect(onExportYaml).not.toHaveBeenCalled();
    expect(getByRole(container, "textbox", { name: "评审规则" })).toHaveProperty(
      "value",
      "invalid",
    );
  });

  it("keeps legacy empty tools until an admin explicitly selects provider defaults, and can restore no tools", async () => {
    const user = userEvent.setup();
    const props = await renderDialog();
    await act(async () => fireEvent.click(getByTestIdInternal("hr")));
    const summary = container.querySelector<HTMLElement>('summary[aria-label="工具策略"]')!;
    await user.click(summary);
    const policy = getByRole(container, "combobox", { name: "工具策略" });
    expect(policy).toHaveProperty("value", "allowlist");
    expect(within(container).getByText("无工具（空白名单）")).toBeTruthy();
    await user.selectOptions(policy, "provider-default");
    expect(getByRole(container, "listbox", { name: "工具" })).toHaveProperty("disabled", true);
    await user.click(getByRole(container, "button", { name: "保存团队" }));
    expect(props.onSave).toHaveBeenLastCalledWith(
      expect.objectContaining({
        organization: expect.objectContaining({
          nodes: expect.arrayContaining([expect.objectContaining({ id: "hr", tools: null })]),
        }),
      }),
    );
    expect(props.organization.nodes[0]!.tools).toEqual([]);
    await user.selectOptions(policy, "allowlist");
    expect(getByRole(container, "listbox", { name: "工具" })).toHaveProperty("disabled", false);
    await user.click(getByRole(container, "button", { name: "保存团队" }));
    expect(props.onSave).toHaveBeenLastCalledWith(
      expect.objectContaining({
        organization: expect.objectContaining({
          nodes: expect.arrayContaining([expect.objectContaining({ id: "hr", tools: [] })]),
        }),
      }),
    );
  });

  it("renders the board structure: header, team config, canvas, config form and footer", async () => {
    await renderDialog();
    const dialog = getByRole(container, "dialog");
    expect(within(dialog).getByRole("heading", { name: "组织架构" })).toBeTruthy();
    expect(within(dialog).getByLabelText("团队名称")).toHaveProperty("value", "HR 团队");
    expect(within(dialog).getByLabelText("团队描述")).toHaveProperty(
      "value",
      "负责组织发展与人力资源运营",
    );
    expect(within(dialog).getByRole("button", { name: "添加节点" })).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "导入 YAML" })).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "导出 YAML" })).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "保存团队" })).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "取消" })).toBeTruthy();
    expect(within(dialog).getByText("12 个节点 · 2 个绑定 Agent")).toBeTruthy();
    // 画布节点卡片可点选
    expect(within(dialog).getByTestId("hr")).toBeTruthy();
    expect(within(dialog).getByTestId("recruit").textContent).toContain("招聘");
    expect(within(dialog).getByTestId("recruit").textContent).toContain("Codex");
    expect(within(dialog).getByTestId("td").textContent).toContain("未绑定");
  });

  it("selects a node and edits its fields; multi-parent select offers adjacent-layer nodes", async () => {
    const user = userEvent.setup();
    await renderDialog();
    // 选中第三层节点 TA：候选上级是相邻第二层。
    await act(async () => {
      fireEvent.click(getByTestIdInternal("ta"));
    });
    expect(getByRole(container, "heading", { name: "岗位配置 · TA" })).toBeTruthy();
    const name = getByRole(container, "textbox", { name: "名称" }) as HTMLInputElement;
    expect(name.value).toBe("TA");
    await user.type(name, "校招");
    expect((getByRole(container, "textbox", { name: "名称" }) as HTMLInputElement).value).toBe(
      "TA校招",
    );

    const parents = getByRole(container, "listbox", { name: "汇报给" }) as HTMLSelectElement;
    const labels = Array.from(parents.options).map((o) => o.textContent);
    // 相邻上层（第二层）节点才是候选；根与同层第三层节点不出现。
    expect(labels).toContain("TD");
    expect(labels).not.toContain("HR 总管");
    expect(labels).not.toContain("TA");
    const executor = getByRole(container, "combobox", { name: "执行者" }) as HTMLSelectElement;
    expect(Array.from(executor.options).map((o) => o.textContent)).toEqual(
      expect.arrayContaining(["未绑定", "人员 · 王敏", "Agent · Codex"]),
    );
  });

  it("adds a node under the current selection and selects it; refuses a fourth layer", async () => {
    const user = userEvent.setup();
    await renderDialog();
    await act(async () => {
      fireEvent.click(getByTestIdInternal("ssc"));
    });
    await user.click(getByRole(container, "button", { name: "添加节点" }));
    expect(getByRole(container, "heading", { name: "岗位配置 · 新岗位" })).toBeTruthy();
    expect(within(container).getByText("13 个节点 · 2 个绑定 Agent")).toBeTruthy();

    // 第三层节点下不能再加：提示另选上级且不新增节点。
    await user.click(getByRole(container, "button", { name: "添加节点" }));
    expect(within(container).getByText("第三层节点下不能再添加，请选择其他上级节点")).toBeTruthy();
    expect(within(container).getByText("13 个节点 · 2 个绑定 Agent")).toBeTruthy();
  });

  it("previews deletion impact and cascades only after explicit confirmation; root cannot be deleted", async () => {
    const user = userEvent.setup();
    await renderDialog();
    await act(async () => {
      fireEvent.click(getByTestIdInternal("ssc"));
    });
    await user.click(getByRole(container, "button", { name: "删除" }));
    const overlay = getByRole(container, "alertdialog");
    expect(within(overlay).getByText("删除「SSC」")).toBeTruthy();
    for (const child of ["TA", "入转调离", "薪酬核算", "社保公积金"]) {
      expect(within(overlay).getByText(child)).toBeTruthy();
    }
    expect(within(overlay).getByText(/孤立下属/i)).toBeTruthy();
    const confirm = within(overlay).getByRole<HTMLButtonElement>("button", { name: "确认删除" });
    expect(confirm.disabled).toBe(true);
    expect(within(overlay).getByRole("checkbox", { name: "一并删除 TA" })).toHaveProperty(
      "checked",
      false,
    );
    await user.selectOptions(within(overlay).getByRole("combobox", { name: "「TA」改挂到" }), "td");
    for (const child of ["入转调离", "薪酬核算", "社保公积金"]) {
      await user.click(within(overlay).getByRole("checkbox", { name: `一并删除 ${child}` }));
    }
    expect(confirm.disabled).toBe(false);
    await user.click(confirm);
    expect(within(container).getByText("8 个节点 · 2 个绑定 Agent")).toBeTruthy();
    expect(getByTestIdInternal("ta")).toBeTruthy();

    // 根节点无删除入口。
    await act(async () => {
      fireEvent.click(getByTestIdInternal("hr"));
    });
    expect(() => getByRole(container, "button", { name: "删除" })).toThrow();
  });

  it.each(["existing leaf", "new leaf", "new manager"])(
    "restores adjacent parents after clearing them and failing validation on a %s",
    async (kind) => {
      const user = userEvent.setup();
      const organization = boardOrganization();
      organization.nodes.find((node) => node.id === "ta")!.parentIds = ["ssc", "td"];
      const props = await renderDialog({ organization });
      const initialSelection = kind === "existing leaf" ? "ta" : kind === "new leaf" ? "ssc" : "hr";
      await act(() => user.click(getByTestIdInternal(initialSelection)));
      if (kind !== "existing leaf") {
        await act(() => user.click(getByRole(container, "button", { name: "添加节点" })));
      }
      const selected = container.querySelector('[data-node-id][aria-pressed="true"]')!;
      const selectedId = selected.getAttribute("data-node-id")!;
      const parents = getByRole(container, "listbox", { name: "汇报给" }) as HTMLSelectElement;
      const originalParents = kind === "new manager" ? ["hr"] : ["td", "ssc"];
      await act(() => user.selectOptions(parents, originalParents));
      const adjacentOptions = Array.from(parents.options, (option) => option.value);
      await act(() => user.deselectOptions(parents, originalParents));
      await act(() => user.click(getByRole(container, "button", { name: "保存团队" })));
      expect(props.onSave).not.toHaveBeenCalled();
      expect(getByRole(container, "list", { name: "节点校验问题" })).toBeTruthy();
      expect(getByTestIdInternal(selectedId).getAttribute("aria-pressed")).toBe("true");
      expect(Array.from(parents.options, (option) => option.value)).toEqual(adjacentOptions);
      expect(adjacentOptions).not.toContain(selectedId);
      expect(adjacentOptions).not.toContain("onboard");
      if (kind !== "new manager") {
        expect(adjacentOptions).not.toContain("hr");
        await act(() => user.click(getByRole(container, "button", { name: "添加节点" })));
        expect(
          within(container).getByText("第三层节点下不能再添加，请选择其他上级节点"),
        ).toBeTruthy();
      }
      await act(() => user.click(getByTestIdInternal("hr")));
      await act(() => user.click(getByTestIdInternal(selectedId)));
      const restoredParents = getByRole(container, "listbox", {
        name: "汇报给",
      }) as HTMLSelectElement;
      await act(() => user.selectOptions(restoredParents, originalParents));
      await act(() => user.click(getByRole(container, "button", { name: "保存团队" })));
      expect(props.onSave).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          organization: expect.objectContaining({
            nodes: expect.arrayContaining([
              expect.objectContaining({ id: selectedId, parentIds: originalParents }),
            ]),
          }),
        }),
      );
    },
  );

  it.each([
    {
      selectedId: "ta",
      originalParent: "ssc",
      invalidParent: "hr",
      issue: "节点只能汇报给相邻上层的节点",
    },
    {
      selectedId: "ssc",
      originalParent: "hr",
      invalidParent: "ta",
      issue: "汇报关系不能成环",
    },
  ])(
    "blocks saving a repaired draft with an injected $invalidParent parent",
    async ({ selectedId, originalParent, invalidParent, issue }) => {
      const user = userEvent.setup();
      const props = await renderDialog();
      await act(() => user.click(getByTestIdInternal(selectedId)));
      const parents = getByRole(container, "listbox", { name: "汇报给" }) as HTMLSelectElement;
      await act(() => user.deselectOptions(parents, [originalParent]));
      await act(() => user.click(getByRole(container, "button", { name: "保存团队" })));
      await act(() => user.selectOptions(parents, [originalParent]));
      expect(Array.from(parents.options, (option) => option.value)).not.toContain(invalidParent);
      const option = document.createElement("option");
      option.value = invalidParent;
      parents.appendChild(option);
      await act(() => user.selectOptions(parents, [originalParent, invalidParent]));
      await act(() => user.click(getByRole(container, "button", { name: "保存团队" })));
      expect(props.onSave).not.toHaveBeenCalled();
      expect(props.onClose).not.toHaveBeenCalled();
      expect(
        within(getByRole(container, "list", { name: "校验问题" })).getByText(issue),
      ).toBeTruthy();
    },
  );

  it("keeps the draft on invalid YAML import and applies after preview on success", async () => {
    const user = userEvent.setup();
    await renderDialog();
    await user.click(getByRole(container, "button", { name: "导入 YAML" }));
    const input = getByRole(container, "textbox", {
      name: "导入 YAML 内容",
    }) as HTMLTextAreaElement;
    await act(async () => {
      fireEvent.change(input, { target: { value: "formatVersion: 99" } });
    });
    await user.click(getByRole(container, "button", { name: "解析并预览" }));
    expect(within(container).getByText(/不支持的格式版本/)).toBeTruthy();
    expect(within(container).getByText("12 个节点 · 2 个绑定 Agent")).toBeTruthy();

    // 成功路径：预览差异后应用。
    await act(async () => {
      fireEvent.click(getByTestIdInternal("hr"));
    });
    await user.click(getByRole(container, "button", { name: "添加节点" }));
    const imported =
      "formatVersion: 1\nteam:\n  name: HR 团队\n  description: 负责组织发展与人力资源运营\nrootNodeId: od\nnodes:\n  - id: od\n    name: OD\n    type: role\n    parentIds: []\n";
    await act(async () => {
      fireEvent.change(input, { target: { value: imported } });
    });
    await user.click(getByRole(container, "button", { name: "解析并预览" }));
    const previewDialog = getByRole(container, "dialog", { name: "导入预览" });
    await user.click(getByRole(previewDialog, "button", { name: "应用到草稿" }));
    expect(within(container).getByText("1 个节点 · 0 个绑定 Agent")).toBeTruthy();
  });

  it.each([true, false])(
    "resolves portable Pi hints only to usable local instances (%s)",
    async (available) => {
      const user = userEvent.setup();
      const props = await renderDialog({
        agentInstances: [
          { id: "local-pi", name: "Pi", provider: "pi", available, models: ["default"] },
        ],
      });
      await user.click(getByRole(container, "button", { name: "导入 YAML" }));
      const input = getByRole(container, "textbox", { name: "导入 YAML 内容" });
      await act(async () => {
        fireEvent.change(input, {
          target: {
            value: `formatVersion: 1
team: {name: ReArc}
rootNodeId: lead
nodes:
  - id: lead
    name: Lead
    type: role
    parentIds: []
    binding: {kind: agent, provider: pi}
    assignee: {kind: agent, instanceId: other-machine}
  - id: human
    name: Reviewer
    type: role
    parentIds: [lead]
    binding: {kind: person}
    assignee: {kind: person, personId: other-person}
`,
          },
        });
      });
      await user.click(getByRole(container, "button", { name: "解析并预览" }));
      const preview = getByRole(container, "dialog", { name: "导入预览" });
      expect(
        within(preview).getByText(`需重新绑定人员或 Agent 的节点：${available ? 1 : 2} 个`),
      ).toBeTruthy();
      await user.click(getByRole(preview, "button", { name: "应用到草稿" }));
      expect(
        within(container).getByText(`2 个节点 · ${available ? 1 : 0} 个绑定 Agent`),
      ).toBeTruthy();
      await act(() => user.click(getByRole(container, "button", { name: "保存团队" })));
      expect(props.onSave).toHaveBeenCalledWith(
        expect.objectContaining({
          organization: expect.objectContaining({
            nodes: [
              expect.objectContaining({
                id: "lead",
                assignee: available ? { kind: "agent", instanceId: "local-pi" } : null,
                models: available ? ["default"] : [],
              }),
              expect.objectContaining({ id: "human", assignee: null }),
            ],
          }),
        }),
      );
    },
  );

  it("exports YAML without private bindings", async () => {
    let capturedExport = "";
    await renderDialog({
      onExportYaml: (yaml) => {
        capturedExport = yaml;
      },
    });
    await userEvent.type(getByRole(container, "textbox", { name: "团队名称" }), " draft");
    await userEvent.click(getByRole(container, "button", { name: "导出 YAML" }));
    const exportDialog = getByRole(container, "dialog", { name: "导出 YAML" });
    await userEvent.click(within(exportDialog).getByRole("button", { name: "下载 YAML" }));
    expect(capturedExport).toContain("formatVersion: 1");
    expect(capturedExport).not.toContain("codex-1");
    await act(() => {
      fireEvent(exportDialog, new Event("cancel", { bubbles: true, cancelable: true }));
    });
    expect(within(container).queryByRole("dialog", { name: "导出 YAML" })).toBeNull();
    expect(within(container).queryByRole("alertdialog", { name: "未保存的修改" })).toBeNull();
  });

  it("disables save while submitting, keeps the draft on failure and locates issues", async () => {
    const onSave = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, message: "保存失败，请重试" })
      .mockResolvedValueOnce({ ok: true, revision: 2 });
    const user = userEvent.setup();
    await renderDialog({ onSave });
    const save = getByRole(container, "button", { name: "保存团队" }) as HTMLButtonElement;
    await user.click(save);
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(within(container).getByText("保存失败，请重试")).toBeTruthy();
    expect(
      (getByRole(container, "button", { name: "保存团队" }) as HTMLButtonElement).disabled,
    ).toBe(false);

    await user.click(getByRole(container, "button", { name: "保存团队" }));
    expect(onSave).toHaveBeenCalledTimes(2);
  });

  it("guards unsaved changes on cancel: confirm abandons, otherwise closes directly", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    await renderDialog({ onClose });
    // 无修改直接关闭。
    await user.click(getByRole(container, "button", { name: "取消" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("asks for confirmation before abandoning a dirty draft", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    await renderDialog({ onClose });
    await act(async () => {
      fireEvent.click(getByTestIdInternal("od"));
    });
    await user.type(getByRole(container, "textbox", { name: "名称" }), "x");
    await user.click(getByRole(container, "button", { name: "取消" }));
    const guard = getByRole(container, "alertdialog");
    expect(within(guard).getByText(/未保存的修改/)).toBeTruthy();
    await user.click(getByRole(guard, "button", { name: "继续编辑" }));
    expect(onClose).not.toHaveBeenCalled();
    await user.click(getByRole(container, "button", { name: "取消" }));
    await user.click(
      getByRole(getByRole(container, "alertdialog"), "button", { name: "放弃修改" }),
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

// helper: container.querySelectorAll('[data-node-id]') finder used via fireEvent
function getByTestIdInternal(testId: string): HTMLElement {
  const el = container.querySelector(`[data-node-id="${testId}"]`);
  if (!el) throw new Error(`node ${testId} not found`);
  return el as HTMLElement;
}
