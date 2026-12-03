import { act } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { renderDom } from "../../test/renderDom";
import { TaskMessageComposer } from "./TaskMessageComposer";
import type { TaskMessagePort, TaskMessageRequest } from "./taskMessagePort";
import type { ComposerContext } from "./taskComposer.logic";

const context: ComposerContext = {
  rootRole: { name: "项目总监" },
  roles: [{ id: "research", name: "研究员" }],
  steps: [
    { id: "draft", title: "写初稿", attempt: 2, status: "done", nodeId: "node-draft" },
    { id: "review", title: "初审", attempt: 1, status: "failed", nodeId: "node-review" },
    { id: "later", title: "后续步骤", attempt: 1, status: "pending", nodeId: "node-later" },
  ],
  task: { taskId: "task-1", title: "招聘运营 #1" },
};

function setup(
  options: {
    failSends?: number;
    rejectNext?: Error;
    supportsTaskChange?: boolean;
    firstSendGate?: Promise<void>;
  } = {},
) {
  const sent: TaskMessageRequest[] = [];
  let remainingFailures = options.failSends ?? 0;
  let rejection = options.rejectNext;
  let gate = options.firstSendGate;
  const port: TaskMessagePort = {
    supportsTaskChange: options.supportsTaskChange ?? false,
    send: vi.fn(async (request: TaskMessageRequest) => {
      if (gate !== undefined) {
        const current = gate;
        gate = undefined;
        await current;
      }
      if (rejection !== undefined) {
        const next = rejection;
        rejection = undefined;
        throw next;
      }
      if (remainingFailures > 0) {
        remainingFailures -= 1;
        throw new Error("回执丢失");
      }
      sent.push(request);
    }),
    upload: vi.fn(async (item) => ({ materialId: `material-${item.name}`, name: item.name })),
  };
  const element = (taskId: string, override?: ComposerContext) => (
    <TaskMessageComposer
      context={override ?? context}
      port={port}
      storageKey={`workbench:root-draft:${taskId}`}
      onSent={vi.fn()}
    />
  );
  return { port, sent, element };
}

const textarea = (container: HTMLElement) =>
  container.querySelector("textarea") as HTMLTextAreaElement;
const alertOf = (container: HTMLElement) => container.querySelector('[role="alert"]');
const sendButton = (container: HTMLElement) =>
  container.querySelector<HTMLButtonElement>('button[type="submit"]')!;

async function type(container: HTMLElement, value: string, caret = value.length) {
  const area = textarea(container);
  await act(() => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    setter.call(area, value);
    area.setSelectionRange(caret, caret);
    area.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function press(container: HTMLElement, key: string, init: KeyboardEventInit = {}) {
  await act(() => {
    textarea(container).dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }),
    );
  });
}

async function selectMode(container: HTMLElement, value: "question" | "feedback") {
  const select = container.querySelector("select") as HTMLSelectElement;
  await act(() => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

async function upload(container: HTMLElement, name: string) {
  const picker = container.querySelector<HTMLInputElement>('input[type="file"]')!;
  await act(async () => {
    Object.defineProperty(picker, "files", {
      configurable: true,
      value: [new File(["内容"], name, { type: "text/plain" })],
    });
    picker.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await act(async () => {});
}

describe("task message composer", () => {
  it("names the real root role and sends an unaddressed message once", async () => {
    sessionStorage.clear();
    const { element, port, sent } = setup();
    await using screen = await renderDom(element("task-1"));
    expect(screen.container.textContent).toContain("项目总监");
    expect(screen.container.textContent).toContain("普通问答");

    await type(screen.container, "这条任务进展如何");
    await act(() => sendButton(screen.container).click());

    expect(port.send).toHaveBeenCalledTimes(1);
    expect(sent[0]).toMatchObject({
      mode: "message",
      recipient: { kind: "root" },
      text: "这条任务进展如何",
      step: null,
    });
    expect(textarea(screen.container).value).toBe("");
  });

  it("asks a chosen role by default and only sends feedback when explicitly chosen", async () => {
    sessionStorage.clear();
    const { element, sent } = setup();
    await using screen = await renderDom(element("task-1"));
    await type(screen.container, "@");
    await press(screen.container, "Enter");
    await type(screen.container, "这项是谁负责的");
    await act(() => sendButton(screen.container).click());
    expect(sent[0]).toMatchObject({
      mode: "question",
      recipient: { kind: "role", roleId: "research" },
      step: null,
    });

    await type(screen.container, "@");
    await press(screen.container, "Enter");
    await type(screen.container, "这个岗位的产出需要更细");
    await selectMode(screen.container, "feedback");
    await act(() => sendButton(screen.container).click());
    expect(sent[1]).toMatchObject({ mode: "feedback", step: null });
  });

  it("only accepts a candidate on Enter when the input method is not composing", async () => {
    sessionStorage.clear();
    const { element } = setup();
    await using screen = await renderDom(element("task-1"));
    await type(screen.container, "@研");
    await press(screen.container, "Enter", { isComposing: true });
    expect(textarea(screen.container).value).toBe("@研");
    await press(screen.container, "Enter");
    expect(textarea(screen.container).value).toBe("");
  });

  it("targets the chosen step and its current attempt, keeping other branches untouched", async () => {
    sessionStorage.clear();
    const { element, sent } = setup();
    await using screen = await renderDom(element("task-1"));
    await type(screen.container, "/审");
    await press(screen.container, "Enter");
    await press(screen.container, "Enter");
    await type(screen.container, "按原要求再跑一次");
    expect(screen.container.textContent).toContain("初审");

    await act(() => sendButton(screen.container).click());
    expect(sent[0]).toMatchObject({
      mode: "step",
      step: { stepId: "review", attempt: 1, action: "retry" },
      text: "按原要求再跑一次",
    });
  });

  it("never offers a step that accepts no action, and never sends the raw trigger", async () => {
    sessionStorage.clear();
    const { element, port } = setup();
    await using screen = await renderDom(element("task-1"));
    await type(screen.container, "/后续");
    expect(screen.container.querySelector('[role="listbox"]')).toBeNull();
    expect(sendButton(screen.container).disabled).toBe(true);
    await press(screen.container, "Enter");
    await act(async () => {});
    expect(port.send).not.toHaveBeenCalled();

    await type(screen.container, "/没有这个步骤");
    await press(screen.container, "Enter");
    await act(async () => {});
    expect(port.send).not.toHaveBeenCalled();
    expect(textarea(screen.container).value).toBe("/没有这个步骤");
  });

  it("blocks an unavailable explicit role instead of re-targeting the root", async () => {
    sessionStorage.clear();
    sessionStorage.setItem(
      "workbench:root-draft:task-1",
      JSON.stringify({
        text: "这是谁负责",
        roleId: "gone",
        step: null,
        taskScope: false,
        intent: "question",
      }),
    );
    const { element, port, sent } = setup();
    await using screen = await renderDom(element("task-1"));
    expect(alertOf(screen.container)?.textContent).toContain("不可用");
    expect(sendButton(screen.container).disabled).toBe(true);
    await act(() => sendButton(screen.container).click());
    expect(port.send).not.toHaveBeenCalled();

    const removeRecipient = screen.container.querySelector<HTMLButtonElement>(
      'button[aria-label="移除收件岗位"]',
    )!;
    await act(() => removeRecipient.click());
    expect(alertOf(screen.container)).toBeNull();
    await act(() => sendButton(screen.container).click());
    await act(async () => {});
    expect(sent[0]).toMatchObject({ mode: "message", recipient: { kind: "root" } });
  });

  it("closes a stranded action menu when a refresh removes the pending step", async () => {
    sessionStorage.clear();
    const { element, port, sent } = setup();
    await using screen = await renderDom(element("task-1"));
    await type(screen.container, "/审");
    await press(screen.container, "Enter");
    expect(screen.container.querySelectorAll('[role="option"]').length).toBeGreaterThan(0);

    // The run refreshes and the chosen step is no longer offered.
    await screen.rerender(element("task-1", { ...context, steps: [] }));
    expect(screen.container.querySelectorAll('[role="option"]').length).toBe(0);
    expect(sendButton(screen.container).disabled).toBe(true);

    await press(screen.container, "Escape");
    expect(sendButton(screen.container).disabled).toBe(false);
    await act(() => sendButton(screen.container).click());
    await act(async () => {});
    expect(port.send).toHaveBeenCalledTimes(1);
    // The recovered send is ordinary chat with no step, never the vanished one.
    expect(sent[0]).toMatchObject({ mode: "message", step: null });
  });

  it("labels the step action candidates in the active language", async () => {
    sessionStorage.clear();
    const { element } = setup();
    await using screen = await renderDom(element("task-1"));
    await type(screen.container, "/审");
    await press(screen.container, "Enter");
    const options = [...screen.container.querySelectorAll('[role="option"]')].map(
      (option) => option.textContent,
    );
    expect(options).toEqual(["按原要求重试", "重做", "调整这一步"]);
  });

  it("blocks a step action with a recipient instead of showing a false recipient", async () => {
    sessionStorage.clear();
    const { element, port } = setup();
    await using screen = await renderDom(element("task-1"));
    await type(screen.container, "/审");
    await press(screen.container, "Enter");
    await press(screen.container, "Enter");
    await type(screen.container, "@");
    await press(screen.container, "Enter");
    await type(screen.container, "按原要求再跑一次");

    expect(alertOf(screen.container)?.textContent).toContain("根节点");
    expect(sendButton(screen.container).disabled).toBe(true);
    await act(() => sendButton(screen.container).click());
    expect(port.send).not.toHaveBeenCalled();
  });

  it("clears a task-wide scope when a step action replaces it", async () => {
    sessionStorage.clear();
    const { element, sent } = setup();
    await using screen = await renderDom(element("task-1"));
    const scopeMark = () =>
      screen.container.querySelector('[data-mark="scope"]')?.textContent ?? "";
    await type(screen.container, "=");
    await press(screen.container, "Enter");
    expect(scopeMark()).toContain("当前任务");
    await type(screen.container, "/审");
    await press(screen.container, "Enter");
    await press(screen.container, "Enter");
    await type(screen.container, "按原要求再跑一次");
    expect(scopeMark()).not.toContain("当前任务");
    await act(() => sendButton(screen.container).click());
    expect(sent[0]).toMatchObject({ mode: "step", step: { stepId: "review" } });
  });

  it("closes an open candidate list on Esc and lets typing reopen it", async () => {
    sessionStorage.clear();
    const { element, sent } = setup();
    await using screen = await renderDom(element("task-1"));
    await type(screen.container, "/审");
    expect(screen.container.querySelector('[role="listbox"]')).not.toBeNull();
    await press(screen.container, "Escape");
    expect(screen.container.querySelector('[role="listbox"]')).toBeNull();
    // The dismissed trigger does not swallow the next send.
    await type(screen.container, "按原要求再跑一次");
    await act(() => sendButton(screen.container).click());
    expect(sent[0]).toMatchObject({ mode: "message", step: null });
    // Typing a trigger again reopens the list.
    await type(screen.container, "/审");
    expect(screen.container.querySelector('[role="listbox"]')).not.toBeNull();
  });

  it("dismisses a trigger with no rows on Enter, then sends on the next Enter", async () => {
    sessionStorage.clear();
    const { element, sent } = setup();
    await using screen = await renderDom(element("task-1"));
    await type(screen.container, "/没有这个步骤");
    expect(sendButton(screen.container).disabled).toBe(true);
    await press(screen.container, "Enter");
    expect(screen.container.querySelector('[role="listbox"]')).toBeNull();
    expect(sendButton(screen.container).disabled).toBe(false);
    await press(screen.container, "Enter");
    await act(async () => {});
    expect(sent[0]).toMatchObject({ mode: "message", text: "/没有这个步骤" });
  });

  it("blocks an orphan stored step instead of sending it as ordinary chat", async () => {
    sessionStorage.clear();
    sessionStorage.setItem(
      "workbench:root-draft:task-1",
      JSON.stringify({
        text: "重做这一步",
        roleId: null,
        step: { stepId: "gone", action: "redo" },
        taskScope: false,
        intent: "question",
      }),
    );
    const { element, port } = setup();
    await using screen = await renderDom(element("task-1"));
    expect(alertOf(screen.container)?.textContent).toContain("当前执行轮");
    expect(sendButton(screen.container).disabled).toBe(true);
    await act(() => sendButton(screen.container).click());
    expect(port.send).not.toHaveBeenCalled();
    const removeStep = screen.container.querySelector<HTMLButtonElement>(
      'button[aria-label="移除步骤范围"]',
    )!;
    await act(() => removeStep.click());
    expect(alertOf(screen.container)).toBeNull();
    expect(sendButton(screen.container).disabled).toBe(false);
  });

  it("blocks `=` until a real structural sender exists", async () => {
    sessionStorage.clear();
    const { element, port } = setup();
    await using screen = await renderDom(element("task-1"));
    await type(screen.container, "=");
    await press(screen.container, "Enter");
    await type(screen.container, "把审核拆成两步");

    expect(screen.container.textContent).toContain("下一版");
    expect(sendButton(screen.container).disabled).toBe(true);
    await act(() => sendButton(screen.container).click());
    expect(port.send).not.toHaveBeenCalled();
  });

  it("routes `=` to a real structural sender when one is supplied", async () => {
    sessionStorage.clear();
    const { element, sent } = setup({ supportsTaskChange: true });
    await using screen = await renderDom(element("task-1"));
    await type(screen.container, "=");
    await press(screen.container, "Enter");
    await type(screen.container, "把审核拆成两步");
    await act(() => sendButton(screen.container).click());
    expect(sent[0]).toMatchObject({ mode: "task", text: "把审核拆成两步" });
  });

  it("clears a dead step scope after a stale rejection, keeping the text", async () => {
    sessionStorage.clear();
    const rejectNext = Object.assign(new Error("任务步骤已变化，请重新选择当前步骤。"), {
      code: "stale_step",
    });
    const { element, port, sent } = setup({ rejectNext });
    await using screen = await renderDom(element("task-1"));
    await type(screen.container, "/审");
    await press(screen.container, "Enter");
    await press(screen.container, "Enter");
    await type(screen.container, "再跑一次");
    await act(() => sendButton(screen.container).click());
    await act(async () => {});

    expect(alertOf(screen.container)?.textContent).toContain("重新选择");
    expect(textarea(screen.container).value).toBe("再跑一次");
    expect(screen.container.textContent).not.toContain("初审");

    await act(() => sendButton(screen.container).click());
    await act(async () => {});
    expect(port.send).toHaveBeenCalledTimes(2);
    expect(sent[0]!.requestId).not.toBe(vi.mocked(port.send).mock.calls[0]![0].requestId);
    expect(sent[0]!.mode).toBe("message");
  });

  it("recovers the exact step request across a remount after the step moved", async () => {
    sessionStorage.clear();
    const moved: ComposerContext = {
      ...context,
      steps: [{ id: "review", title: "初审", attempt: 2, status: "failed", nodeId: "node-review" }],
    };
    const key = "workbench:root-draft:task-1";
    sessionStorage.setItem(
      key,
      JSON.stringify({
        text: "按原要求再跑一次",
        roleId: null,
        step: { stepId: "review", attempt: 1, action: "retry" },
        taskScope: false,
        intent: "question",
        pending: "req-1",
      }),
    );
    sessionStorage.setItem(
      `${key}:pending-request`,
      JSON.stringify({
        requestId: "req-1",
        text: "按原要求再跑一次",
        recipient: { kind: "root" },
        mode: "step",
        step: {
          stepId: "review",
          attempt: 1,
          action: "retry",
          nodeId: "node-review",
          planVersionId: "wf-1@3",
        },
        materialIds: [],
        retry: false,
      }),
    );
    const { element, port, sent } = setup();
    await using screen = await renderDom(element("task-1", moved));
    expect(sendButton(screen.container).disabled).toBe(false);
    await act(() => sendButton(screen.container).click());
    await act(async () => {});

    expect(port.send).toHaveBeenCalledTimes(1);
    expect(sent[0]).toMatchObject({
      requestId: "req-1",
      mode: "step",
      retry: true,
      step: {
        stepId: "review",
        attempt: 1,
        action: "retry",
        nodeId: "node-review",
        planVersionId: "wf-1@3",
      },
    });
  });

  it("fails closed on a reloaded step receipt without a saved payload", async () => {
    sessionStorage.clear();
    const moved: ComposerContext = {
      ...context,
      steps: [{ id: "review", title: "初审", attempt: 2, status: "failed", nodeId: "node-review" }],
    };
    const key = "workbench:root-draft:task-1";
    sessionStorage.setItem(
      key,
      JSON.stringify({
        text: "按原要求再跑一次",
        roleId: null,
        step: { stepId: "review", attempt: 1, action: "retry" },
        taskScope: false,
        intent: "question",
        pending: "req-1",
      }),
    );
    const { element, port } = setup();
    await using screen = await renderDom(element("task-1", moved));
    expect(alertOf(screen.container)?.textContent).toContain("无法恢复");
    expect(sendButton(screen.container).disabled).toBe(true);
    await act(() => sendButton(screen.container).click());
    expect(port.send).not.toHaveBeenCalled();

    // The explicit reselect clears the dead receipt.
    const removeStep = screen.container.querySelector<HTMLButtonElement>(
      'button[aria-label="移除步骤范围"]',
    )!;
    await act(() => removeStep.click());
    expect(sendButton(screen.container).disabled).toBe(false);
  });

  it("blocks a fresh draft whose pinned attempt moved, without sending it", async () => {
    sessionStorage.clear();
    const moved: ComposerContext = {
      ...context,
      steps: [{ id: "review", title: "初审", attempt: 2, status: "failed", nodeId: "node-review" }],
    };
    const key = "workbench:root-draft:task-1";
    sessionStorage.setItem(
      key,
      JSON.stringify({
        text: "按原要求再跑一次",
        roleId: null,
        step: { stepId: "review", attempt: 1, action: "retry" },
        taskScope: false,
        intent: "question",
      }),
    );
    const { element, port } = setup();
    await using screen = await renderDom(element("task-1", moved));
    expect(alertOf(screen.container)?.textContent).toContain("重新选择");
    expect(sendButton(screen.container).disabled).toBe(true);
    await act(() => sendButton(screen.container).click());
    expect(port.send).not.toHaveBeenCalled();
  });

  it("freezes scope while a send is outstanding and replays the exact request", async () => {
    sessionStorage.clear();
    const gate = Promise.withResolvers<void>();
    const { element, port, sent } = setup({ failSends: 1, firstSendGate: gate.promise });
    await using screen = await renderDom(element("task-1"));
    await type(screen.container, "@");
    await press(screen.container, "Enter");
    await type(screen.container, "这项是谁负责的");
    await act(() => sendButton(screen.container).click());

    // The request is in flight: its marks, mode and files are frozen.
    const removeRecipient = screen.container.querySelector<HTMLButtonElement>(
      'button[aria-label="移除收件岗位"]',
    )!;
    expect(removeRecipient.disabled).toBe(true);
    await act(() => removeRecipient.click());
    expect(screen.container.textContent).toContain("研究员");
    expect(screen.container.querySelector<HTMLSelectElement>("select")!.disabled).toBe(true);

    gate.resolve();
    await act(async () => {});
    expect(alertOf(screen.container)?.textContent).toContain("回执丢失");

    // The retry replays the same request id, text and role.
    await act(() => sendButton(screen.container).click());
    await act(async () => {});
    expect(port.send).toHaveBeenCalledTimes(2);
    expect(sent[0]).toMatchObject({
      mode: "question",
      recipient: { kind: "role", roleId: "research" },
      text: "这项是谁负责的",
    });
    expect(sent[0]!.requestId).toBe(vi.mocked(port.send).mock.calls[0]![0].requestId);
  });

  it("keeps the text, recipient and request id when a send fails, then retries the same request", async () => {
    sessionStorage.clear();
    const { element, port, sent } = setup({ failSends: 1 });
    await using screen = await renderDom(element("task-1"));
    await type(screen.container, "请重试这次提问");
    await act(() => sendButton(screen.container).click());
    await act(async () => {});

    expect(alertOf(screen.container)?.textContent).toContain("回执丢失");
    expect(textarea(screen.container).value).toBe("请重试这次提问");
    await act(() => sendButton(screen.container).click());
    await act(async () => {});
    expect(port.send).toHaveBeenCalledTimes(2);
    expect(sent[0]!.requestId).toBe(vi.mocked(port.send).mock.calls[0]![0].requestId);
    expect(sent).toHaveLength(1);
  });

  it("keeps unsent drafts, marks and selected files per scope", async () => {
    sessionStorage.clear();
    const { element } = setup();
    {
      await using first = await renderDom(element("task-1"));
      await type(first.container, "@");
      await press(first.container, "Enter");
      await type(first.container, "任务一的草稿");
      await upload(first.container, "预算.txt");
    }
    {
      await using second = await renderDom(element("task-2"));
      expect(textarea(second.container).value).toBe("");
      expect(second.container.textContent).not.toContain("预算.txt");
      await type(second.container, "任务二的草稿");
    }
    await using back = await renderDom(element("task-1"));
    expect(textarea(back.container).value).toBe("任务一的草稿");
    expect(back.container.textContent).toContain("研究员");
    expect(back.container.textContent).toContain("预算.txt");
  });
});

describe("task message attachments", () => {
  it("sends an uploaded file with an ordinary message so the root role can read it", async () => {
    sessionStorage.clear();
    const { element, sent, port } = setup();
    await using screen = await renderDom(element("task-1"));
    await upload(screen.container, "报价单.txt");
    await type(screen.container, "请据此报价");
    await act(() => sendButton(screen.container).click());
    await act(async () => {});

    expect(port.upload).toHaveBeenCalledTimes(1);
    expect(sent[0]!.materialIds).toEqual(["material-报价单.txt"]);
    expect(sent[0]!.text).toBe("请据此报价");
  });

  it("names the scope control in the attachment correction", async () => {
    sessionStorage.clear();
    const step = setup();
    {
      await using screen = await renderDom(step.element("task-1"));
      await upload(screen.container, "附件.txt");
      await type(screen.container, "/审");
      await press(screen.container, "Enter");
      await press(screen.container, "Enter");
      expect(alertOf(screen.container)?.textContent).toContain("步骤范围");
    }
    sessionStorage.clear();
    const task = setup();
    {
      await using screen = await renderDom(task.element("task-1"));
      await upload(screen.container, "附件.txt");
      await type(screen.container, "=");
      await press(screen.container, "Enter");
      expect(alertOf(screen.container)).toBeNull();
      const promotion = screen.container.querySelector<HTMLInputElement>('input[type="checkbox"]');
      expect(promotion).not.toBeNull();
      expect(promotion!.checked).toBe(false);
    }
    sessionStorage.clear();
    const role = setup();
    {
      await using screen = await renderDom(role.element("task-1"));
      await upload(screen.container, "附件.txt");
      await type(screen.container, "@");
      await press(screen.container, "Enter");
      expect(alertOf(screen.container)?.textContent).toContain("收件岗位");
    }
  });

  it("keeps a file instead of dropping it when the selected mode cannot carry it", async () => {
    sessionStorage.clear();
    const { element, port, sent } = setup();
    await using screen = await renderDom(element("task-1"));
    await upload(screen.container, "附件.txt");
    await type(screen.container, "@");
    await press(screen.container, "Enter");
    await type(screen.container, "给岗位反馈");

    expect(alertOf(screen.container)?.textContent).toContain("附件只随");
    expect(sendButton(screen.container).disabled).toBe(true);
    await act(() => sendButton(screen.container).click());
    expect(port.send).not.toHaveBeenCalled();
    expect(screen.container.textContent).toContain("附件.txt");

    // Removing the recipient returns to an ordinary message, which may carry the file.
    const removeRecipient = screen.container.querySelector<HTMLButtonElement>(
      'button[aria-label="移除收件岗位"]',
    )!;
    await act(() => removeRecipient.click());
    expect(alertOf(screen.container)).toBeNull();
    await act(() => sendButton(screen.container).click());
    await act(async () => {});
    expect(sent[0]!.materialIds).toEqual(["material-附件.txt"]);
    expect(sent[0]!.mode).toBe("message");
  });
});
