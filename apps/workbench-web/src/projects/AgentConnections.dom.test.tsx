import { act } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { AgentConnectionsDialog } from "../../features/agents/AgentConnectionsDialog";
import { AgentConnections } from "../../../../packages/workbench-core/src/agents/application/AgentConnections";
import {
  boardInstances,
  fakeProbe,
  inMemoryStore,
} from "../../../../packages/workbench-core/test/agents/fixtures";
import { fillInput, renderDom } from "../../test/renderDom";
import { ProductApp } from "./ProductApp";

describe("native Agent dialog controls", () => {
  it("keeps controlled drafts per instance when switching between providers and instances without saving or checking", async () => {
    using _dialogMethods = installDialogMethods();
    const instances = boardInstances();
    instances.push({
      ...instances[1]!,
      instanceId: "codex-secondary",
      displayName: "Codex secondary",
      isDefault: false,
    });
    const store = inMemoryStore(instances);
    const gateway = new AgentConnections({ store, probe: fakeProbe() });
    const baseline = structuredClone(store.current());
    using save = vi.spyOn(gateway, "saveInstance");
    using check = vi.spyOn(gateway, "checkConnection");
    using load = vi.spyOn(gateway, "getSnapshot");
    const onClose = vi.fn();
    await using screen = await renderDom(
      <AgentConnectionsDialog
        gateway={gateway}
        loadImpact={async () => ({ nodes: [], workflows: [] })}
        initialSummary={await gateway.getSnapshot()}
        open
        onClose={onClose}
      />,
    );
    const dialog = screen.container.querySelector("dialog")!;
    const selectedButtons = () => [
      ...dialog.querySelectorAll<HTMLButtonElement>(".agent-summary-item"),
    ];
    const executable = () => dialog.querySelector<HTMLInputElement>('[aria-label="可执行文件"]')!;
    const options = () => dialog.querySelector<HTMLInputElement>('[aria-label="启动参数"]')!;
    const button = (name: string) =>
      [...dialog.querySelectorAll<HTMLButtonElement>("button")].find(
        (entry) => entry.textContent?.trim() === name,
      )!;
    const select = async (index: number) => {
      await act(() => selectedButtons()[index]!.click());
      expect(selectedButtons()[index]!.getAttribute("aria-current")).toBe("true");
      expect(dialog.querySelector(".agent-detail-header")?.textContent).toContain(
        instances[index]!.displayName,
      );
      expect(screen.container.querySelector("dialog")).toBe(dialog);
    };
    for (const [index] of instances.entries()) {
      await select(index);
      const input = executable();
      await fillInput(input, `draft-executable-${index}`);
      await fillInput(options(), `--draft-options-${index}`);
      expect(executable()).toBe(input);
      expect(executable().value).toBe(`draft-executable-${index}`);
      expect(options().value).toBe(`--draft-options-${index}`);
      expect(button("保存").disabled).toBe(false);
    }
    for (const index of [3, 2, 1, 0, 1, 2, 3]) {
      await select(index);
      expect(executable().value).toBe(`draft-executable-${index}`);
      expect(options().value).toBe(`--draft-options-${index}`);
    }
    await act(() => button("＋ 添加").click());
    const variableName = () => dialog.querySelector<HTMLInputElement>('[aria-label="变量名"]')!;
    const variableValue = () => dialog.querySelector<HTMLInputElement>('[aria-label="变量值"]')!;
    await fillInput(variableName(), "DRAFT_TOKEN");
    await fillInput(variableValue(), "synthetic-draft");
    await act(() =>
      dialog.querySelector<HTMLButtonElement>('[role="switch"][aria-label="密钥"]')!.click(),
    );
    expect(variableName().value).toBe("DRAFT_TOKEN");
    expect(variableValue().value).toBe("synthetic-draft");
    expect(variableValue().type).toBe("password");
    await select(1);
    expect(dialog.querySelector('[aria-label="变量名"]')).toBeNull();
    await select(3);
    expect(variableName().value).toBe("DRAFT_TOKEN");
    expect(variableValue().value).toBe("synthetic-draft");
    expect(variableValue().type).toBe("password");
    await act(() => dialog.querySelector<HTMLButtonElement>('[aria-label="删除变量"]')!.click());
    expect(dialog.querySelector('[aria-label="变量名"]')).toBeNull();
    for (const index of [3, 2, 1, 0]) {
      await select(index);
      expect(executable().value).toBe(`draft-executable-${index}`);
      await act(() => button("放弃修改").click());
      expect(executable().value).toBe("");
      expect(options().value).toBe("");
      expect(button("保存").disabled).toBe(true);
    }
    expect(onClose).not.toHaveBeenCalled();
    expect(load).toHaveBeenCalledTimes(1);
    expect(save).not.toHaveBeenCalled();
    expect(check).not.toHaveBeenCalled();
    expect(store.current()).toEqual(baseline);
  });

  it("keeps launch edits, provider selection, save and discard functional with the pane footer", async () => {
    using _dialogMethods = installDialogMethods();
    const instances = boardInstances();
    const secret = instances.find((instance) => instance.provider === "claude-code")!.envVars[1]!;
    secret.name = "ANTHROPIC_AUTH_TOKEN";
    const store = inMemoryStore(instances);
    const probe = fakeProbe();
    const gateway = new AgentConnections({ store, probe });
    await using screen = await renderDom(
      <AgentConnectionsDialog
        gateway={gateway}
        loadImpact={async () => ({ nodes: [], workflows: [] })}
        open
        onClose={vi.fn()}
      />,
    );
    const container = screen.container;
    const button = (name: string) => {
      const control = [...container.querySelectorAll("button")].find(
        (entry) => entry.getAttribute("aria-label") === name || entry.textContent?.trim() === name,
      );
      expect(control, name).toBeDefined();
      return control!;
    };
    const select = async (provider: string) => {
      const control = [
        ...container.querySelectorAll<HTMLButtonElement>(".agent-connections-sidebar button"),
      ].find((entry) => entry.textContent?.includes(provider))!;
      await act(() => control.click());
    };
    await select("Codex");
    expect(button("当前默认").disabled).toBe(true);
    const footer = container.querySelector(".agent-dialog-footer")!;
    expect(footer.closest("nav")).toBeNull();
    expect(footer.parentElement?.querySelector(".agent-detail-header")).not.toBeNull();
    await fillInput(
      container.querySelector<HTMLInputElement>('[aria-label="可执行文件"]')!,
      "codex-custom",
    );
    await select("Pi");
    await act(() => button("启用").click());
    expect(store.current().find((instance) => instance.provider === "pi")!.enabled).toBe(false);
    await act(() => button("启用").click());
    expect(store.current().find((instance) => instance.provider === "pi")!.enabled).toBe(true);
    await select("Codex");
    expect(container.querySelector<HTMLInputElement>('[aria-label="可执行文件"]')!.value).toBe(
      "codex-custom",
    );
    await act(() => button("保存").click());
    expect(
      store.current().find((instance) => instance.provider === "codex")!.launch.executable,
    ).toBe("codex-custom");
    await fillInput(
      container.querySelector<HTMLInputElement>('[aria-label="可执行文件"]')!,
      "discard-me",
    );
    await act(() => button("⟳ 检查连接").click());
    expect(probe.calls).toMatchObject([
      { origin: "saved", launch: { executable: "codex-custom" } },
    ]);
    expect(container.querySelector<HTMLInputElement>('[aria-label="可执行文件"]')!.value).toBe(
      "discard-me",
    );
    await act(() => button("放弃修改").click());
    expect(container.querySelector<HTMLInputElement>('[aria-label="可执行文件"]')!.value).toBe(
      "codex-custom",
    );
    await select("Claude Code");
    expect(container.querySelectorAll(".agent-launch-fields input")).toHaveLength(5);
    expect(container.querySelector<HTMLInputElement>('input[type="password"]')!.value).not.toBe(
      secret.value,
    );
    const environment = container.querySelector('section[aria-label="环境变量"]')!;
    expect(environment.querySelectorAll("li")).toHaveLength(2);
    await act(() => button("＋ 添加").click());
    expect(environment.querySelectorAll("li")).toHaveLength(3);
    await act(() =>
      environment.querySelectorAll<HTMLButtonElement>('[aria-label="删除变量"]')[2]!.click(),
    );
    expect(environment.querySelectorAll("li")).toHaveLength(2);
    await fillInput(
      environment.querySelectorAll<HTMLInputElement>('[aria-label="变量名"]')[1]!,
      "RENAMED_TOKEN",
    );
    await act(() => button("保存").click());
    expect(
      store.current().find((instance) => instance.provider === "claude-code")?.envVars[1],
    ).toMatchObject({ name: "RENAMED_TOKEN", value: secret.value, secret: true });
    expect(container.querySelector<HTMLInputElement>('input[type="password"]')!.value).toBe(
      "••••••••",
    );
    await fillInput(
      container.querySelector<HTMLInputElement>('[aria-label="添加自定义模型 ID"]')!,
      "review-custom",
    );
    await act(() => button("添加模型").click());
    await act(() => button("收藏 review-custom").click());
    expect(
      store
        .current()
        .find((instance) => instance.provider === "claude-code")!
        .models.find((model) => model.id === "review-custom")!.favorite,
    ).toBe(true);
    await act(() => button("启用 Claude Opus").click());
    expect(
      store
        .current()
        .find((instance) => instance.provider === "claude-code")!
        .models.find((model) => model.id === "claude-opus")!.enabled,
    ).toBe(true);
    await act(() => button("设为默认").click());
    expect(store.current().find((instance) => instance.provider === "claude-code")!.isDefault).toBe(
      true,
    );
  });

  it("keeps the navigation availability count current after saving and closing Agents", async () => {
    using _dialogMethods = installDialogMethods();
    using _fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ teams: [] }));
    const store = inMemoryStore();
    const gateway = new AgentConnections({ store });
    using _save = vi.spyOn(gateway, "saveInstance").mockImplementation(async (id, draft) => {
      const instances = await store.load();
      const edited = instances.find((instance) => instance.instanceId === id)!;
      edited.authState = "authenticated";
      await store.save(instances);
      return AgentConnections.prototype.saveInstance.call(gateway, id, draft);
    });
    await using screen = await renderDom(<ProductApp mounts={{ agentGateway: gateway }} />);
    const nav = screen.container.querySelector(".product-nav")!;
    expect(nav.textContent).toContain("2 / 3 可用");
    expect(screen.container.querySelector(".agent-connections-dialog")).toBeNull();
    const button = (name: string) =>
      [...screen.container.querySelectorAll("button")].find(
        (entry) => entry.getAttribute("aria-label") === name || entry.textContent?.trim() === name,
      )!;
    await act(() =>
      [...nav.querySelectorAll("button")]
        .find((entry) => entry.textContent?.includes("Agent 连接"))!
        .click(),
    );
    await fillInput(
      screen.container.querySelector<HTMLInputElement>('[aria-label="可执行文件"]')!,
      "pi-saved",
    );
    await act(() => button("保存").click());
    await act(() => button("关闭").click());
    expect(nav.textContent).toContain("3 / 3 可用");
  });
});

function installDialogMethods() {
  const prototype = HTMLDialogElement.prototype;
  const originals = ["showModal", "close"].map((name) => ({
    name,
    descriptor: Object.getOwnPropertyDescriptor(prototype, name),
  }));
  Object.defineProperties(prototype, {
    showModal: {
      configurable: true,
      value(this: HTMLDialogElement) {
        this.setAttribute("open", "");
      },
    },
    close: {
      configurable: true,
      value(this: HTMLDialogElement) {
        this.removeAttribute("open");
      },
    },
  });
  return {
    [Symbol.dispose]() {
      for (const { name, descriptor } of originals) {
        if (descriptor) Object.defineProperty(prototype, name, descriptor);
        else Reflect.deleteProperty(prototype, name);
      }
    },
  };
}
