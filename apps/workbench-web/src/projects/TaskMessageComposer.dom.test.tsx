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
    { id: "draft", title: "写初稿", attempt: 2, status: "done" },
    { id: "review", title: "初审", attempt: 1, status: "failed" },
  ],
  task: { taskId: "task-1", title: "招聘运营 #1" },
};

function setup(options: { failSends?: number } = {}) {
  const sent: TaskMessageRequest[] = [];
  let remainingFailures = options.failSends ?? 0;
  const port: TaskMessagePort = {
    send: vi.fn(async (request: TaskMessageRequest) => {
      if (remainingFailures > 0) {
        remainingFailures -= 1;
        throw new Error("回执丢失");
      }
      sent.push(request);
    }),
    upload: vi.fn(async (file: File) => ({ materialId: `material-${file.name}`, name: file.name })),
  };
  const element = (taskId: string) => (
    <TaskMessageComposer
      context={context}
      port={port}
      storageKey={`workbench:root-draft:${taskId}`}
      onSent={vi.fn()}
    />
  );
  return { port, sent, element };
}

const textarea = (container: HTMLElement) =>
  container.querySelector("textarea") as HTMLTextAreaElement;
const alertOf = (container: HTMLElement) => container.querySelector('[role="alert"]')!;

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

const sendButton = (container: HTMLElement) =>
  container.querySelector<HTMLButtonElement>('button[type="submit"]')!;

describe("task message composer", () => {
  it("names the real root role and sends an unaddressed message once", async () => {
    const { element, port, sent } = setup();
    sessionStorage.clear();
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

  it("sends feedback to the chosen role without changing the task or step", async () => {
    const { element, sent } = setup();
    sessionStorage.clear();
    await using screen = await renderDom(element("task-1"));
    await type(screen.container, "@");
    await press(screen.container, "Enter");
    await type(screen.container, "这个岗位的产出需要更细");

    await act(() => sendButton(screen.container).click());
    expect(sent[0]).toMatchObject({
      mode: "feedback",
      recipient: { kind: "role", roleId: "research" },
      text: "这个岗位的产出需要更细",
      step: null,
    });
  });

  it("only accepts a candidate on Enter when the input method is not composing", async () => {
    const { element } = setup();
    sessionStorage.clear();
    await using screen = await renderDom(element("task-1"));
    await type(screen.container, "@研");
    await press(screen.container, "Enter", { isComposing: true });
    expect(textarea(screen.container).value).toBe("@研");
    await press(screen.container, "Enter");
    expect(textarea(screen.container).value).toBe("");
  });

  it("targets the chosen step and its current attempt, keeping other branches untouched", async () => {
    const { element, sent } = setup();
    sessionStorage.clear();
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

  it("asks for the root role when = is combined with another recipient", async () => {
    const { element, port } = setup();
    sessionStorage.clear();
    await using screen = await renderDom(element("task-1"));
    await type(screen.container, "@");
    await press(screen.container, "Enter");
    await type(screen.container, "=");
    await press(screen.container, "Enter");
    await type(screen.container, "把审核拆成两步");

    expect(alertOf(screen.container).textContent).toContain("根节点");
    expect(sendButton(screen.container).disabled).toBe(true);
    expect(port.send).not.toHaveBeenCalled();
  });

  it("keeps the text, recipient and request id when a send fails, then retries the same request", async () => {
    const { element, port, sent } = setup({ failSends: 1 });
    sessionStorage.clear();
    await using screen = await renderDom(element("task-1"));
    await type(screen.container, "请重试这次提问");
    await act(() => sendButton(screen.container).click());
    await act(async () => {});

    expect(alertOf(screen.container).textContent).toContain("回执丢失");
    expect(textarea(screen.container).value).toBe("请重试这次提问");
    await act(() => sendButton(screen.container).click());
    await act(async () => {});
    expect(port.send).toHaveBeenCalledTimes(2);
    expect(sent[0]!.requestId).toBe(vi.mocked(port.send).mock.calls[0]![0].requestId);
    expect(sent).toHaveLength(1);
  });

  it("keeps unsent drafts per scope", async () => {
    const { element } = setup();
    sessionStorage.clear();
    {
      await using first = await renderDom(element("task-1"));
      await type(first.container, "任务一的草稿");
    }
    {
      await using second = await renderDom(element("task-2"));
      expect(textarea(second.container).value).toBe("");
      await type(second.container, "任务二的草稿");
    }
    await using back = await renderDom(element("task-1"));
    expect(textarea(back.container).value).toBe("任务一的草稿");
  });
});

describe("task message attachments", () => {
  it("sends an uploaded file with this message so the root role can read it", async () => {
    const { element, sent, port } = setup();
    sessionStorage.clear();
    await using screen = await renderDom(element("task-1"));
    const picker = screen.container.querySelector<HTMLInputElement>('input[type="file"]')!;
    await act(async () => {
      Object.defineProperty(picker, "files", {
        configurable: true,
        value: [new File(["报价单"], "报价单.txt", { type: "text/plain" })],
      });
      picker.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await type(screen.container, "请据此报价");
    await act(() => sendButton(screen.container).click());
    await act(async () => {});

    expect(port.upload).toHaveBeenCalledTimes(1);
    expect(sent[0]!.materialIds).toEqual(["material-报价单.txt"]);
    expect(sent[0]!.text).toBe("请据此报价");
  });

  it("keeps the uploaded file across a failed send and its retry", async () => {
    const { element, sent } = setup({ failSends: 1 });
    sessionStorage.clear();
    await using screen = await renderDom(element("task-1"));
    const picker = screen.container.querySelector<HTMLInputElement>('input[type="file"]')!;
    await act(async () => {
      Object.defineProperty(picker, "files", {
        configurable: true,
        value: [new File(["附件"], "附件.txt", { type: "text/plain" })],
      });
      picker.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await type(screen.container, "看看附件");
    await act(() => sendButton(screen.container).click());
    await act(async () => {});
    expect(screen.container.textContent).toContain("附件.txt");
    await act(() => sendButton(screen.container).click());
    await act(async () => {});
    expect(sent).toHaveLength(1);
    expect(sent[0]!.materialIds).toEqual(["material-附件.txt"]);
  });
});
