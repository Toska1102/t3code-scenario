import { act } from "react";
import { expect, it, vi } from "vite-plus/test";

import { renderDom } from "../../test/renderDom";
import { RootGoalComposer } from "./RootGoalComposer";

const project = { id: "message-project", name: "材料项目", teamId: "team", workDirectory: null };

async function selectFile(container: HTMLElement, name = "补充.txt") {
  const picker = container.querySelector<HTMLInputElement>('input[type="file"]');
  expect(picker).not.toBeNull();
  await act(() => {
    Object.defineProperty(picker!, "files", {
      configurable: true,
      value: [new File(["补充证据"], name, { type: "text/plain" })],
    });
    picker!.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

it("shows project materials immediately and uses the configured lead role", async () => {
  sessionStorage.clear();
  using _fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(
    Response.json({
      organization: {
        rootNodeId: "lead",
        nodes: [{ id: "lead", name: "项目总监", reviewRules: [] }],
      },
    }),
  );
  await using screen = await renderDom(<RootGoalComposer project={project} />);
  const materials = screen.container.querySelector(".root-goal-materials")!;
  expect(screen.container.querySelector("details")).toBeNull();
  expect(materials.querySelector('input[type="file"]')).not.toBeNull();
  expect(
    [...materials.querySelectorAll("button")].some((button) => button.textContent === "选择文件"),
  ).toBe(true);
  expect(materials.querySelector('textarea[aria-label="补充材料（可选）"]')).not.toBeNull();
  expect(screen.container.querySelector('button[type="submit"]')?.textContent).toBe("交给项目总监");
  expect(screen.container.querySelector('a[href$="/settings"]')).toBeNull();
});

it.each(["configured", "standalone default"])(
  "submits selected organization rules with a %s reviewer and preserves the scoped selection on retry",
  async (assignment) => {
    sessionStorage.clear();
    const submissions: Record<string, unknown>[] = [];
    using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (String(input).endsWith("/teams/team/organization")) {
        const rule = { id: "accept", taskType: "验收", reviewerNodeId: "human", required: false };
        return Response.json({
          ...(assignment === "standalone default" ? { defaultReviewerId: "local-reviewer" } : {}),
          organization: {
            nodes: [
              { id: "research", name: "研究", reviewRules: [rule] },
              { id: "draft", name: "写作", reviewRules: [rule] },
              {
                id: "human",
                name: "评审人",
                reviewRules: [],
                assignee:
                  assignment === "configured" ? { kind: "person", personId: "reviewer" } : null,
              },
            ],
          },
        });
      }
      expect(String(input)).toBe("/api/workbench/projects/message-project/goals");
      submissions.push(JSON.parse(String(init?.body)));
      return Response.json({ error: { message: "发送回执丢失" } }, { status: 503 });
    });
    {
      await using screen = await renderDom(<RootGoalComposer project={project} />);
      await act(() =>
        [...screen.container.querySelectorAll("button")]
          .find((button) => button.textContent === "为本次任务添加人工评审")!
          .click(),
      );
      const choices = screen.container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
      expect(choices).toHaveLength(2);
      expect([...choices].every((choice) => !choice.checked)).toBe(true);
      await act(() => choices[0]!.click());
      await act(() => {
        const textarea = screen.container.querySelector("textarea")!;
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
          textarea,
          "核实证据",
        );
        textarea.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(() => screen.container.querySelector("form")!.requestSubmit());
      expect(submissions[0]?.reviewRequirements).toEqual({
        teamId: "team",
        rules: [{ ownerNodeId: "research", ruleId: "accept" }],
      });
    }
    await using screen = await renderDom(<RootGoalComposer project={project} />);
    await act(() => screen.container.querySelector("form")!.requestSubmit());
    expect(submissions).toEqual([submissions[0], submissions[0]]);
    sessionStorage.clear();
  },
);

it.each([401, 403, 404, 503])(
  "retains clarification attachments across upload retry, removal, reload and message retry after HTTP %s",
  async (status) => {
    sessionStorage.clear();
    const uploads: string[] = [];
    const messages: Record<string, unknown>[] = [];
    using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (String(input).endsWith("/materials")) {
        uploads.push(new Headers(init?.headers).get("idempotency-key")!);
        if (uploads.length === 1)
          return Response.json({ error: { message: "上传中断" } }, { status: 503 });
        return Response.json({ material: { materialId: `wbmat-${uploads.length}` } });
      }
      expect(String(input)).toBe("/api/workbench/projects/message-project/goals/task/messages");
      messages.push(JSON.parse(String(init?.body)));
      return Response.json({ error: { code: "not_found", message: "消息回执丢失" } }, { status });
    });
    {
      await using screen = await renderDom(<RootGoalComposer project={project} taskId="task" />);
      await act(() => {
        const textarea = screen.container.querySelector("textarea")!;
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
          textarea,
          "请结合附件澄清",
        );
        textarea.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await selectFile(screen.container);
      await vi.waitFor(() => expect(screen.container.textContent).toContain("上传中断"));
      expect(
        screen.container.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled,
      ).toBe(true);
      await act(() =>
        [...screen.container.querySelectorAll("button")]
          .find((button) => button.textContent === "重试上传")!
          .click(),
      );
      await vi.waitFor(() => expect(screen.container.textContent).toContain("已附上"));
      expect(uploads[1]).toBe(uploads[0]);
      await selectFile(screen.container, "丢弃.txt");
      await vi.waitFor(() => expect(uploads).toHaveLength(3));
      await act(() =>
        screen.container.querySelector<HTMLButtonElement>('[aria-label="移除 丢弃.txt"]')!.click(),
      );
      expect(screen.container.textContent).not.toContain("丢弃.txt");
    }
    {
      await using screen = await renderDom(<RootGoalComposer project={project} taskId="task" />);
      expect(screen.container.textContent).toContain("补充.txt");
      await act(() => screen.container.querySelector("form")!.requestSubmit());
      await vi.waitFor(() => expect(screen.container.textContent).toContain("消息回执丢失"));
    }
    await using screen = await renderDom(<RootGoalComposer project={project} taskId="task" />);
    expect(screen.container.querySelector<HTMLInputElement>('input[type="file"]')!.disabled).toBe(
      true,
    );
    await act(() => screen.container.querySelector("form")!.requestSubmit());
    await vi.waitFor(() => expect(messages).toHaveLength(2));
    expect(messages[0]).toEqual({
      text: "请结合附件澄清",
      requestId: expect.any(String),
      materialIds: ["wbmat-2"],
    });
    expect(messages[1]).toEqual(messages[0]);
    expect(uploads).toHaveLength(3);
    sessionStorage.clear();
  },
);

it("keeps valid uploads after validation rejection and clears them only after an acknowledged message", async () => {
  sessionStorage.clear();
  const messages: Record<string, unknown>[] = [];
  let uploads = 0;
  const onSent = vi.fn();
  using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    if (String(input).endsWith("/materials")) {
      uploads += 1;
      return Response.json({ material: { materialId: "wbmat-valid" } });
    }
    messages.push(JSON.parse(String(init?.body)));
    return messages.length === 1
      ? Response.json({ error: { message: "请补充说明" } }, { status: 422 })
      : new Response(null, { status: 204 });
  });
  await using screen = await renderDom(
    <RootGoalComposer project={project} taskId="task" onSent={onSent} />,
  );
  await act(() => {
    const textarea = screen.container.querySelector("textarea")!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      textarea,
      "补充证据",
    );
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await selectFile(screen.container, "有效.txt");
  await vi.waitFor(() => expect(screen.container.textContent).toContain("已附上"));
  await selectFile(screen.container, "不支持.exe");
  expect(screen.container.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(
    true,
  );
  await act(() =>
    screen.container.querySelector<HTMLButtonElement>('[aria-label="移除 不支持.exe"]')!.click(),
  );
  await act(() => screen.container.querySelector("form")!.requestSubmit());
  await vi.waitFor(() => expect(screen.container.textContent).toContain("请补充说明"));
  expect(screen.container.querySelector<HTMLInputElement>('input[type="file"]')!.disabled).toBe(
    false,
  );
  expect(screen.container.textContent).toContain("有效.txt");
  await act(() => screen.container.querySelector("form")!.requestSubmit());
  await vi.waitFor(() => expect(onSent).toHaveBeenCalledOnce());
  expect(screen.container.querySelector("textarea")!.value).toBe("");
  expect(screen.container.textContent).not.toContain("有效.txt");
  expect(messages.map((message) => message.materialIds)).toEqual([
    ["wbmat-valid"],
    ["wbmat-valid"],
  ]);
  expect(messages[0]!.requestId).not.toBe(messages[1]!.requestId);
  expect(uploads).toBe(1);
  sessionStorage.clear();
});

it.each([undefined, "task"])(
  "allows replacing a missing receipt before retrying without changing uncertain retry identity (task %s)",
  async (taskId) => {
    sessionStorage.clear();
    const submissions: Record<string, unknown>[] = [];
    let uploads = 0;
    using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (String(input).endsWith("/materials")) {
        uploads += 1;
        return Response.json({ material: { materialId: `wbmat-${uploads}` } });
      }
      expect(String(input)).toBe(
        `/api/workbench/projects/message-project/goals${taskId ? "/task/messages" : ""}`,
      );
      submissions.push(JSON.parse(String(init?.body)));
      return submissions.length === 1
        ? Response.json(
            { error: { code: "materials_not_found", message: "附件已移除" } },
            { status: 404 },
          )
        : Response.json({ error: { message: "发送回执丢失" } }, { status: 503 });
    });
    {
      await using screen = await renderDom(
        <RootGoalComposer project={project} {...(taskId ? { taskId } : {})} />,
      );
      await act(() => {
        const textarea = screen.container.querySelector("textarea")!;
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
          textarea,
          "请读取附件",
        );
        textarea.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await selectFile(screen.container, "已移除.txt");
      await vi.waitFor(() => expect(screen.container.textContent).toContain("已附上"));
      await act(() => screen.container.querySelector("form")!.requestSubmit());
      await vi.waitFor(() => expect(screen.container.textContent).toContain("附件已移除"));
      expect(screen.container.querySelector<HTMLInputElement>('input[type="file"]')!.disabled).toBe(
        false,
      );
    }
    {
      await using screen = await renderDom(
        <RootGoalComposer project={project} {...(taskId ? { taskId } : {})} />,
      );
      expect(screen.container.querySelector("textarea")!.value).toBe("请读取附件");
      expect(screen.container.querySelector("textarea")!.readOnly).toBe(false);
      await act(() =>
        screen.container
          .querySelector<HTMLButtonElement>('[aria-label="移除 已移除.txt"]')!
          .click(),
      );
      await selectFile(screen.container, "重新上传.txt");
      await vi.waitFor(() => expect(screen.container.textContent).toContain("已附上"));
      await act(() => screen.container.querySelector("form")!.requestSubmit());
      await vi.waitFor(() => expect(screen.container.textContent).toContain("发送回执丢失"));
      expect(screen.container.querySelector<HTMLInputElement>('input[type="file"]')!.disabled).toBe(
        true,
      );
      expect(submissions[1]!.requestId).not.toBe(submissions[0]!.requestId);
      expect(submissions.map((submission) => submission.materialIds)).toEqual([
        ["wbmat-1"],
        ["wbmat-2"],
      ]);
    }
    await using screen = await renderDom(
      <RootGoalComposer project={project} {...(taskId ? { taskId } : {})} />,
    );
    expect(screen.container.querySelector<HTMLInputElement>('input[type="file"]')!.disabled).toBe(
      true,
    );
    await act(() => screen.container.querySelector("form")!.requestSubmit());
    await vi.waitFor(() => expect(submissions).toHaveLength(3));
    expect(submissions[2]).toEqual(submissions[1]);
    expect(uploads).toBe(2);
    sessionStorage.clear();
  },
);

it("does not submit an upload in flight or more than twenty selected receipts", async () => {
  sessionStorage.clear();
  let finishUpload!: (response: Response) => void;
  const firstUpload = new Promise<Response>((resolve) => {
    finishUpload = resolve;
  });
  let uploads = 0;
  const submissions: Record<string, unknown>[] = [];
  using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    if (String(input).endsWith("/materials")) {
      uploads += 1;
      return uploads === 1
        ? firstUpload
        : Response.json({ material: { materialId: `wbmat-${uploads}` } });
    }
    submissions.push(JSON.parse(String(init?.body)));
    return Response.json({ taskId: "new-task" });
  });
  await using screen = await renderDom(<RootGoalComposer project={project} />);
  await act(() => {
    const textarea = screen.container.querySelector("textarea")!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      textarea,
      "检查全部附件",
    );
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await selectFile(screen.container, "first.txt");
  await act(() => screen.container.querySelector("form")!.requestSubmit());
  expect(submissions).toHaveLength(0);
  await act(() => finishUpload(Response.json({ material: { materialId: "wbmat-1" } })));
  const picker = screen.container.querySelector<HTMLInputElement>('input[type="file"]')!;
  await act(() => {
    Object.defineProperty(picker, "files", {
      configurable: true,
      value: Array.from(
        { length: 20 },
        (_, index) => new File(["证据"], `evidence-${index}.txt`, { type: "text/plain" }),
      ),
    });
    picker.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await vi.waitFor(() => expect(screen.container.textContent).toContain("每次最多附上 20 个文件"));
  expect(uploads).toBe(20);
  expect(screen.container.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(
    true,
  );
  await act(() =>
    screen.container
      .querySelector<HTMLButtonElement>('[aria-label="移除 evidence-19.txt"]')!
      .click(),
  );
  await act(() => screen.container.querySelector("form")!.requestSubmit());
  await vi.waitFor(() => expect(submissions).toHaveLength(1));
  expect(submissions[0]!.materialIds).toEqual(
    Array.from({ length: 20 }, (_, index) => `wbmat-${index + 1}`),
  );
  window.history.replaceState({}, "", "/");
  sessionStorage.clear();
});
