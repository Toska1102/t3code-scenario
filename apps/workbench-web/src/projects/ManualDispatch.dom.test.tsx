import { act } from "react";
import { expect, it, vi } from "vite-plus/test";

import { fillInput, renderDom } from "../../test/renderDom";
import { WorkbenchSession, getInitialSession } from "../WorkbenchSession";
import { ProductApp } from "./ProductApp";
import { createNativeFixtures } from "../../test/visual/nativeFixtures";
import type { WorkflowDraft } from "../../../../packages/workbench-contracts/src/workflow/types";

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

it("opens confirmed-version dispatch from the production editor and blocks closing an in-flight submission", async () => {
  using _dialog = installDialogMethods();
  const native = await createNativeFixtures();
  const result = Promise.withResolvers<Response>();
  window.history.replaceState({}, "", "/#/projects/recruiting/workflows/resume/versions/1");
  using _transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = String(input);
    if (path.endsWith("/projects/recruiting"))
      return Response.json({
        id: "recruiting",
        name: "招聘运营",
        teamId: null,
        workDirectory: null,
      });
    if (path.endsWith("/agents")) return Response.json(await native.agents.getSnapshot());
    if (path.endsWith("/workflows/resume"))
      return Response.json({
        project: { id: "recruiting", name: "招聘运营" },
        draft: native.draft,
        teamGraph: native.graph,
        versions: [native.version],
      });
    if (path.endsWith("/versions/1")) return Response.json(native.version);
    if (path.endsWith("/versions/1/form"))
      return Response.json({ title: "简历审核", description: "", fields: [] });
    if (path.endsWith("/versions")) return Response.json([]);
    if (path.endsWith("/activity")) return Response.json(native.activity);
    if (path.endsWith("/versions/1/dispatch") && init?.method === "POST") return result.promise;
    throw new Error(`Unexpected request ${path}`);
  });
  await using screen = await renderDom(<ProductApp />);
  await vi.waitFor(() =>
    expect(screen.container.querySelector(".wb-workflow-editor")).not.toBeNull(),
  );
  const editor = screen.container.querySelector(".wb-workflow-editor")!;
  const trigger = [...editor.querySelectorAll("button")].find(
    (button) => button.textContent === "用此流程派发",
  )!;
  expect(trigger).toBeDefined();
  trigger.focus();
  await act(() => trigger.click());
  await vi.waitFor(() =>
    expect(screen.container.querySelector(".product-dispatch-modal form")).not.toBeNull(),
  );
  expect(window.location.hash).toBe("#/projects/recruiting/workflows/resume/versions/1/dispatch");
  expect(editor.isConnected).toBe(true);
  const dialog = screen.container.querySelector<HTMLDialogElement>("dialog")!;
  await act(() => dialog.querySelector("form")!.requestSubmit());
  await act(() => {
    dialog.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!.click();
    dialog.dispatchEvent(new Event("cancel", { cancelable: true, bubbles: true }));
  });
  expect(dialog.isConnected).toBe(true);
  await act(async () =>
    result.resolve(Response.json({ error: { message: "输入验证失败" } }, { status: 422 })),
  );
  await vi.waitFor(() => expect(dialog.textContent).toContain("输入验证失败"));
  await act(() => dialog.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!.click());
  await vi.waitFor(() =>
    expect(window.location.hash).toBe("#/projects/recruiting/workflows/resume/versions/1"),
  );
  expect(editor.isConnected).toBe(true);
  expect(document.activeElement).toBe(trigger);
});

it("previews and cancels an unconfirmed draft, retains inputs after refusal, and submits through first dispatch", async () => {
  using _dialog = installDialogMethods();
  const native = await createNativeFixtures();
  const draft: WorkflowDraft = {
    ...native.draft,
    status: "draft",
    lastConfirmedVersionNumber: null,
    lastConfirmedRevision: null,
  };
  const editorHash = "#/projects/recruiting/workflows/resume/versions/draft";
  window.history.replaceState({}, "", `/${editorHash}`);
  const commands: unknown[] = [];
  const expectedInput = {
    input: { position: "Product Manager", resume: "configured-resume" },
    draftRevision: draft.revision,
    materialIds: ["configured-resume"],
  };
  using _transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = String(input);
    if (path.endsWith("/projects/recruiting"))
      return Response.json({
        id: "recruiting",
        name: "招聘运营",
        teamId: "team",
        workDirectory: null,
      });
    if (path.endsWith("/agents")) return Response.json(await native.agents.getSnapshot());
    if (path.endsWith("/workflows/resume"))
      return Response.json({
        project: { id: "recruiting", name: "招聘运营" },
        draft,
        teamGraph: native.graph,
        versions: [],
      });
    if (path.endsWith("/first-dispatch")) {
      if (init?.method === "POST") {
        commands.push(JSON.parse(String(init.body)));
        return commands.length === 1
          ? Response.json(
              {
                error: {
                  message: "当前 Agent 不可用",
                  repair: "agents",
                  stepId: draft.steps[0]?.id,
                },
              },
              { status: 422 },
            )
          : Response.json({ taskId: "first-task", runId: "first-run" });
      }
      return Response.json({
        draftRevision: draft.revision,
        versionNumber: 1,
        confirmed: false,
        structureProblems: [],
        deliverable: draft.deliverable,
        steps: [{ id: "review", title: "审核简历", owner: "招聘岗", mode: "execution" }],
        materials: [{ materialId: "configured-resume", name: "resume.txt" }],
        form: {
          title: "简历审核",
          description: "审核候选人",
          fields: [
            { id: "position", label: "岗位", kind: "shortText", required: true, help: "" },
            { id: "resume", label: "简历", kind: "file", required: true, help: "" },
          ],
        },
      });
    }
    if (path.includes("/tasks/first-task"))
      return Response.json({ error: { message: "fixture only" } }, { status: 404 });
    throw new Error(`Unexpected request ${path}`);
  });
  await using screen = await renderDom(<ProductApp />);
  await vi.waitFor(() =>
    expect(screen.container.querySelector(".wb-workflow-editor")).not.toBeNull(),
  );
  const trigger = [
    ...screen.container.querySelectorAll<HTMLButtonElement>(".wb-workflow-editor button"),
  ].find((button) => button.textContent === "继续首次派发")!;
  const open = async () => {
    await act(() => trigger.click());
    await vi.waitFor(() =>
      expect(screen.container.querySelector(".product-dispatch-modal form")).not.toBeNull(),
    );
    return screen.container.querySelector<HTMLDialogElement>(".product-dispatch-modal")!;
  };
  let dialog = await open();
  expect(window.location.hash).toBe(`${editorHash}/dispatch`);
  expect(dialog.textContent).toContain("确认版本预览 · v1");
  expect(dialog.textContent).toContain(draft.deliverable);
  expect(dialog.textContent).toContain("resume.txt");
  expect(dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked).toBe(true);
  expect(commands).toEqual([]);
  using _leave = vi.spyOn(window, "confirm").mockReturnValue(true);
  await act(() => dialog.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!.click());
  await vi.waitFor(() => expect(window.location.hash).toBe(editorHash));
  expect(commands).toEqual([]);
  dialog = await open();
  await fillInput(
    dialog.querySelector<HTMLInputElement>('input[name="position"]')!,
    "Product Manager",
  );
  await act(() => dialog.querySelector("form")!.requestSubmit());
  await vi.waitFor(() => expect(dialog.textContent).toContain("当前 Agent 不可用"));
  expect(dialog.textContent).toContain("返回编辑此步骤");
  expect(dialog.querySelector<HTMLInputElement>('input[name="position"]')?.value).toBe(
    "Product Manager",
  );
  expect(dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked).toBe(true);
  expect(commands).toEqual([expect.objectContaining(expectedInput)]);
  await act(() => dialog.querySelector("form")!.requestSubmit());
  await vi.waitFor(() =>
    expect(window.location.hash).toBe("#/projects/recruiting/tasks/first-task"),
  );
  expect(commands[1]).toEqual(commands[0]);
});

it("keeps the invoking workflow mounted and restores its input and focus when dispatch closes", async () => {
  using _dialog = installDialogMethods();
  window.history.replaceState({}, "", "/#/projects/project-a/workflows/hiring/versions/4");
  using _transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const path = String(input);
    if (path.endsWith("/projects/project-a"))
      return Response.json({ id: "project-a", name: "招聘", teamId: null, workDirectory: null });
    if (path.endsWith("/versions/4/form"))
      return Response.json({ title: "审核简历", description: "", fields: [] });
    if (path.endsWith("/versions")) return Response.json([]);
    if (path.endsWith("/activity")) return Response.json({ tasks: [], workflows: [] });
    throw new Error(`Unexpected request ${path}`);
  });
  await using screen = await renderDom(
    <ProductApp
      mounts={{
        renderWorkflow: ({ navigate, project, workflow }) => (
          <section aria-label="工作流编辑器">
            <input aria-label="草稿名称" defaultValue="简历审核" />
            <button
              onClick={() =>
                navigate({
                  page: "dispatch",
                  projectId: project.id,
                  workflowId: workflow.id,
                  version: workflow.version,
                })
              }
            >
              填写本次输入
            </button>
          </section>
        ),
      }}
    />,
  );
  await vi.waitFor(() =>
    expect(screen.container.querySelector('input[aria-label="草稿名称"]')).not.toBeNull(),
  );
  const editor = screen.container.querySelector('section[aria-label="工作流编辑器"]')!;
  const name = editor.querySelector("input")!;
  await fillInput(name, "未保存的草稿名称");
  const trigger = editor.querySelector("button")!;
  trigger.focus();
  await act(() => trigger.click());
  await vi.waitFor(() => expect(screen.container.querySelector("dialog[open]")).not.toBeNull());
  expect(editor.isConnected).toBe(true);
  expect(name.value).toBe("未保存的草稿名称");
  await act(() =>
    screen.container
      .querySelector('dialog button[aria-label="关闭"]')!
      .dispatchEvent(new MouseEvent("click", { bubbles: true })),
  );
  await vi.waitFor(() =>
    expect(window.location.hash).toBe("#/projects/project-a/workflows/hiring/versions/4"),
  );
  expect(editor.isConnected).toBe(true);
  expect(document.activeElement).toBe(trigger);
  expect(screen.container.querySelector("dialog")).toBeNull();
});

it("dispatches a pinned version and retries an uncertain submission without changing its request ID", async () => {
  using _dialog = installDialogMethods();
  window.history.replaceState({}, "", "/#/projects/project-a/workflows/hiring/versions/2/dispatch");
  const submissions: Record<string, unknown>[] = [];
  using _transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = String(input);
    if (path === "/api/workbench/projects/project-a")
      return Response.json({ id: "project-a", name: "招聘", teamId: null, workDirectory: "/work" });
    if (path.endsWith("/versions/2/form"))
      return Response.json({
        title: "审核简历",
        description: "招聘评审",
        fields: [
          { id: "role", label: "招聘岗位", kind: "shortText", required: true, help: "岗位名称" },
        ],
      });
    if (path.endsWith("/versions")) return Response.json([]);
    if (path.endsWith("/activity")) return Response.json({ tasks: [], workflows: [] });
    if (path.endsWith("/versions/2/dispatch") && init?.method === "POST") {
      submissions.push(JSON.parse(String(init.body)));
      return submissions.length === 1
        ? Response.json({ error: { message: "启动回执暂不可用" } }, { status: 503 })
        : Response.json({ taskId: "manual-2", runId: "run-2" });
    }
    if (path.endsWith("/tasks/manual-2")) return new Promise<Response>(() => {});
    throw new Error(`Unexpected request ${path}`);
  });
  await using screen = await renderDom(<ProductApp />);
  await vi.waitFor(() =>
    expect(screen.container.querySelector('input[name="role"]')).not.toBeNull(),
  );
  const modal = screen.container.querySelector<HTMLDialogElement>(
    'dialog.product-dispatch-modal[aria-label="派发审核简历"]',
  );
  expect(modal).not.toBeNull();
  expect(modal!.contains(screen.container.querySelector('input[name="role"]'))).toBe(true);
  await fillInput(
    screen.container.querySelector<HTMLInputElement>('input[name="role"]')!,
    "设计师",
  );
  await act(() => screen.container.querySelector("form")!.requestSubmit());
  await vi.waitFor(() => expect(screen.container.textContent).toContain("启动回执暂不可用"));
  expect(
    screen.container.querySelector<HTMLInputElement>('input[name="role"]')!.matches(":disabled"),
  ).toBe(true);
  await act(() => screen.container.querySelector("form")!.requestSubmit());
  await vi.waitFor(() => expect(window.location.hash).toBe("#/projects/project-a/tasks/manual-2"));
  expect(submissions).toHaveLength(2);
  expect(submissions[0]).toEqual(submissions[1]);
  expect(submissions[0]).toMatchObject({
    input: { role: "设计师" },
    requestId: expect.any(String),
  });
  expect(Object.keys(submissions[0]!).sort()).toEqual(["input", "requestId"]);
});

it("uploads required file bytes once and dispatches durable material IDs instead of local filenames", async () => {
  using _dialog = installDialogMethods();
  window.history.replaceState({}, "", "/#/projects/project-a/workflows/hiring/versions/1/dispatch");
  const uploads: { body: unknown; key: string | null }[] = [];
  const submissions: Record<string, unknown>[] = [];
  using _transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = String(input);
    if (path === "/api/workbench/projects/project-a")
      return Response.json({ id: "project-a", name: "招聘", teamId: null, workDirectory: "/work" });
    if (path.endsWith("/form"))
      return Response.json({
        title: "审核",
        description: "",
        fields: [{ id: "resume", label: "简历", kind: "file", required: true, help: "上传简历" }],
      });
    if (path.endsWith("/versions")) return Response.json([]);
    if (path.endsWith("/activity"))
      return Response.json({
        workflows: [],
        tasks: [
          {
            kind: "manual",
            id: "old-1",
            title: "同版本任务",
            statusLabel: "已完成",
            workflow: { id: "hiring", version: "1" },
          },
          {
            kind: "manual",
            id: "other-2",
            title: "其他版本任务",
            statusLabel: "已完成",
            workflow: { id: "hiring", version: "2" },
          },
        ],
      });
    if (path.endsWith("/materials")) {
      uploads.push({ body: init?.body, key: new Headers(init?.headers).get("idempotency-key") });
      return Response.json({
        material: { materialId: `wbmat-${uploads.length}`, name: "resume.txt" },
      });
    }
    if (path.endsWith("/dispatch") && init?.method === "POST") {
      submissions.push(JSON.parse(String(init.body)));
      return Response.json({ taskId: "new-file-task", runId: "file-run" });
    }
    if (path.endsWith("/tasks/new-file-task")) return new Promise<Response>(() => {});
    throw new Error(`Unexpected request ${path}`);
  });
  await using screen = await renderDom(<ProductApp />);
  await vi.waitFor(() =>
    expect(screen.container.querySelector('input[type="file"]')).not.toBeNull(),
  );
  await act(() => screen.container.querySelector("form")!.requestSubmit());
  await vi.waitFor(() => expect(screen.container.textContent).toContain("请填写「简历」"));
  expect(submissions).toHaveLength(0);
  const file = new File(["真实文件内容"], "resume.txt", { type: "text/plain" });
  const secondFile = new File(["第二份简历"], "second.txt", { type: "text/plain" });
  await act(() => {
    const input = screen.container.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, "files", { configurable: true, value: [file, secondFile] });
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await vi.waitFor(() => expect(screen.container.textContent).toContain("已附上"));
  expect(screen.container.textContent).toContain("同版本任务");
  expect(screen.container.textContent).not.toContain("其他版本任务");
  await act(() => screen.container.querySelector("form")!.requestSubmit());
  await vi.waitFor(() => expect(submissions).toHaveLength(1));
  expect(uploads).toEqual([
    { body: file, key: expect.any(String) },
    { body: secondFile, key: expect.any(String) },
  ]);
  expect(submissions[0]).toMatchObject({
    input: { resume: "wbmat-1" },
    materialIds: ["wbmat-1", "wbmat-2"],
    fieldMaterialIds: { resume: ["wbmat-1", "wbmat-2"] },
  });
});

it("checks before leaving and retains unsubmitted inputs and selected files on return", async () => {
  using _dialog = installDialogMethods();
  window.history.replaceState({}, "", "/#/projects/project-a/workflows/hiring/versions/9/dispatch");
  using confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  using _transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const path = String(input);
    if (path.endsWith("/projects/project-a"))
      return Response.json({ id: "project-a", name: "招聘", teamId: null, workDirectory: null });
    if (path.endsWith("/form"))
      return Response.json({
        title: "审核",
        description: "",
        fields: [
          { id: "role", label: "岗位", kind: "text", required: true, help: "" },
          { id: "resume", label: "简历", kind: "file", required: true, help: "" },
        ],
      });
    if (path.endsWith("/versions")) return Response.json([]);
    if (path.endsWith("/activity"))
      return Response.json({
        workflows: [],
        tasks: [
          {
            kind: "manual",
            id: "existing",
            title: "已有任务",
            statusLabel: "已完成",
            workflow: { id: "hiring", version: "9" },
          },
        ],
      });
    if (path.endsWith("/tasks/existing")) return new Promise<Response>(() => {});
    throw new Error(`Unexpected request ${path}`);
  });
  await using screen = await renderDom(<ProductApp />);
  await vi.waitFor(() =>
    expect(screen.container.querySelector('input[name="role"]')).not.toBeNull(),
  );
  await fillInput(
    screen.container.querySelector<HTMLInputElement>('input[name="role"]')!,
    "工程师",
  );
  await act(() => {
    const input = screen.container.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, "files", {
      configurable: true,
      value: [new File(["简历"], "kept.txt", { type: "text/plain" })],
    });
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const existing = () =>
    screen.container.querySelector<HTMLAnchorElement>(
      'a[href="#/projects/project-a/tasks/existing"]',
    )!;
  await act(() => existing().click());
  expect(confirm).toHaveBeenCalledOnce();
  expect(window.location.hash).toContain("/versions/9/dispatch");
  confirm.mockReturnValue(true);
  await act(() => existing().click());
  await vi.waitFor(() => expect(window.location.hash).toBe("#/projects/project-a/tasks/existing"));
  await act(() => {
    window.location.hash = "#/projects/project-a/workflows/hiring/versions/9/dispatch";
  });
  await vi.waitFor(() =>
    expect(screen.container.querySelector<HTMLInputElement>('input[name="role"]')?.value).toBe(
      "工程师",
    ),
  );
  expect(screen.container.textContent).toContain("kept.txt");
});

it("switches confirmed versions, revises after refusal, and dispatches retained input and explicitly selected material", async () => {
  using _dialog = installDialogMethods();
  const native = await createNativeFixtures();
  const version = (versionNumber: number) => ({
    ...native.version,
    workflowId: "resume",
    versionNumber,
  });
  const position = { id: "position", label: "岗位", kind: "shortText", required: true };
  const resume = { id: "resume", label: "简历", kind: "file", required: true };
  let editorDraft = native.draft;
  const revised: WorkflowDraft = { ...editorDraft, status: "draft", baseVersionNumber: 2 };
  const posts: { version: number; payload: Record<string, unknown> }[] = [];
  const prefix = "/api/workbench/projects/recruiting";
  window.history.replaceState(
    {},
    "",
    "/#/projects/recruiting/workflows/resume/versions/1/dispatch?fromVersion=1&fromTask=historical",
  );
  using _transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = String(input);
    if (path === prefix)
      return Response.json({
        id: "recruiting",
        name: "招聘运营",
        teamId: null,
        workDirectory: null,
      });
    if (path.endsWith("/agents")) return Response.json(await native.agents.getSnapshot());
    if (path.endsWith("/workflows/resume"))
      return Response.json({
        project: { id: "recruiting", name: "招聘运营" },
        draft: editorDraft,
        teamGraph: native.graph,
        versions: [version(1), version(2)],
      });
    if (path.endsWith("/versions"))
      return Response.json([
        version(2),
        version(1),
        { ...version(4), workflowId: "foreign" },
        { ...version(5), status: "draft" },
      ]);
    if (path.endsWith("/dispatch/source?taskId=historical"))
      return Response.json({
        fields: { resume: "old-file", evidence: "drop-one" },
        fieldMaterialIds: { resume: ["old-file", "old-extra"], evidence: ["drop-one", "drop-two"] },
        materials: [
          { materialId: "old-file", name: "previous.txt" },
          { materialId: "old-extra", name: "previous-extra.txt" },
          { materialId: "drop-one", name: "drop-one.txt" },
          { materialId: "drop-two", name: "drop-two.txt" },
          { materialId: "unknown", name: "unassigned-legacy.txt" },
        ],
      });
    if (path.endsWith("/form")) {
      const fields = [position, resume];
      if (path.includes("/1/"))
        fields.push(
          { ...position, id: "removed", label: "已移除" },
          { ...resume, id: "evidence", label: "证明材料" },
        );
      if (path.includes("/3/")) fields.push({ ...position, id: "priority", label: "优先级" });
      return Response.json({ title: "简历审核", fields });
    }
    if (path.endsWith("/activity"))
      return Response.json({
        workflows: [],
        tasks: [1, 2].map((number) => ({
          kind: "manual",
          id: `task-${number}`,
          title: `版本 ${number} 的任务`,
          statusLabel: "已完成",
          workflow: { id: "resume", version: String(number) },
        })),
      });
    if (path.endsWith("/revisions")) {
      expect(JSON.parse(String(init?.body))).toMatchObject({ versionNumber: 2 });
      editorDraft = revised;
      return Response.json(editorDraft);
    }
    const firstDispatch = path.endsWith("/first-dispatch");
    if (firstDispatch && init?.method !== "POST")
      return Response.json({
        draftRevision: revised.revision,
        versionNumber: 3,
        confirmed: false,
        structureProblems: [],
        deliverable: revised.deliverable,
        steps: [],
        materials: [],
        form: {
          title: "简历审核",
          fields: [position, resume, { ...position, id: "priority", label: "优先级" }],
        },
      });
    if ((firstDispatch || path.endsWith("/dispatch")) && init?.method === "POST") {
      const version = firstDispatch ? 3 : Number(path.split("/").at(-2));
      posts.push({ version, payload: JSON.parse(String(init.body)) });
      if (version === 2)
        return Response.json(
          { error: { code: "dispatch.revision.required", message: "缺少当前组织要求的必审" } },
          { status: 422 },
        );
      if (posts.length === 2)
        return Response.json({ error: { message: "启动待确认" } }, { status: 503 });
      return Response.json({ taskId: "redispatched", runId: "run" });
    }
    if (path.endsWith("/tasks/redispatched")) return new Promise<Response>(() => {});
    throw new Error(`Unexpected request ${path}`);
  });
  await using screen = await renderDom(<ProductApp />);
  const modal = () => screen.container.querySelector("dialog.product-dispatch-modal")!;
  const field = (name: string) => modal()?.querySelector<HTMLInputElement>(`input[name="${name}"]`);
  const submit = () => act(() => modal().querySelector("form")!.requestSubmit());
  const historical = () => [
    ...modal().querySelectorAll<HTMLLabelElement>('section[aria-label="历史材料"] label'),
  ];
  const previous = () => historical()[0]?.querySelector("input");
  await vi.waitFor(() => expect(historical()).toHaveLength(5));
  await vi.waitFor(() => expect(modal().textContent).toContain("版本 1 的任务"));
  expect(previous()?.checked).toBe(false);
  expect(field("position")?.value).toBe("");
  expect(modal().textContent).not.toContain("版本 2 的任务");
  const select = modal().querySelector("select")!;
  expect(select.value).toBe("1");
  expect([...select.options].map((option) => option.value)).toEqual(["2", "1"]);
  await fillInput(field("position")!, "工程师");
  await fillInput(field("removed")!, "旧字段");
  for (const label of historical()) {
    await act(() => label.querySelector("input")!.click());
  }
  await act(() => {
    select.value = "2";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await vi.waitFor(() => expect(modal().textContent).toContain("版本 2 的任务"));
  expect(modal().textContent).not.toContain("版本 1 的任务");
  expect(field("position")?.value).toBe("工程师");
  expect(field("removed")).toBeNull();
  expect(historical().map((label) => label.textContent)).toEqual([
    "previous.txt",
    "previous-extra.txt",
  ]);
  expect(previous()?.checked).toBe(true);
  expect(historical()[1]?.querySelector("input")?.checked).toBe(true);
  await act(() => previous()!.click());
  await submit();
  await vi.waitFor(() => expect(modal().textContent).toContain("缺少当前组织要求的必审"));
  expect(field("position")?.value).toBe("工程师");
  await act(() => previous()!.click());
  const revision = [...modal().querySelectorAll("button")].find((button) =>
    button.textContent?.includes("修订 v2"),
  );
  await act(() => revision!.click());
  await vi.waitFor(() =>
    expect(screen.container.querySelector(".wb-workflow-editor")).not.toBeNull(),
  );
  const continueDispatch = [
    ...screen.container.querySelectorAll(".wb-workflow-editor button"),
  ].find((button) => button.textContent === "继续首次派发") as HTMLButtonElement;
  expect(continueDispatch.disabled).toBe(false);
  await act(() => continueDispatch.click());
  await vi.waitFor(() => expect(modal().textContent).toContain("新增必填项：优先级"));
  expect(field("position")?.value).toBe("工程师");
  expect(previous()?.checked).toBe(true);
  await fillInput(field("priority")!, "当天处理");
  await submit();
  await vi.waitFor(() => expect(modal().textContent).toContain("启动待确认"));
  await submit();
  await vi.waitFor(() => expect(window.location.hash).toContain("/tasks/redispatched"));
  expect(posts.map((post) => post.version)).toEqual([2, 3, 3]);
  expect(posts[0]?.payload).toMatchObject({
    input: { position: "工程师", resume: "old-extra" },
    reuse: { taskId: "historical", materialIds: ["old-extra"] },
  });
  expect(posts[0]?.payload.fieldMaterialIds).toEqual({ resume: ["old-extra"] });
  expect(posts[1]).toEqual(posts[2]);
  expect(posts[1]?.payload).toMatchObject({
    input: { position: "工程师", resume: "old-file", priority: "当天处理" },
    reuse: { taskId: "historical", materialIds: ["old-extra", "old-file"] },
    fieldMaterialIds: { resume: ["old-file", "old-extra"] },
  });
  expect(posts[1]?.payload.requestId).not.toBe(posts[0]?.payload.requestId);
});

it.each([
  { uploaded: false, succeeds: false },
  { uploaded: true, succeeds: false },
  { uploaded: false, succeeds: true },
  { uploaded: true, succeeds: true },
])(
  "retains unmatched inputs until definitive success (uploaded: $uploaded, succeeds: $succeeds)",
  async ({ uploaded, succeeds }) => {
    using _dialog = installDialogMethods();
    const native = await createNativeFixtures();
    const workflowId = `retained-inputs-${uploaded}-${succeeds}`;
    window.history.replaceState(
      {},
      "",
      `/#/projects/project-a/workflows/${workflowId}/versions/1/dispatch`,
    );
    const uploads = Promise.withResolvers<void>();
    if (uploaded) uploads.resolve();
    const released: string[] = [];
    const posts: Record<string, unknown>[] = [];
    const uploadNames: string[] = [];
    using _transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const path = String(input);
      if (path.endsWith("/projects/project-a"))
        return Response.json({ id: "project-a", name: "招聘", teamId: null, workDirectory: null });
      if (path.endsWith("/versions"))
        return Response.json(
          [1, 2].map((versionNumber) => ({ ...native.version, workflowId, versionNumber })),
        );
      if (path.endsWith("/form")) {
        const fields = [
          { id: "keep", label: "保留", kind: "shortText", required: true },
          { id: "changed", label: "类型变化", kind: "shortText", required: false },
          { id: "resume", label: "简历", kind: "file", required: false },
        ];
        if (path.includes("/1/")) {
          fields.push(
            { id: "removed", label: "旧文本", kind: "shortText", required: false },
            { id: "files", label: "旧附件", kind: "file", required: false },
          );
        } else {
          fields[1]!.kind = "longText";
          fields[2]!.kind = "shortText";
          fields.push(
            { id: "removed", label: "新附件", kind: "file", required: false },
            { id: "added", label: "新增必填", kind: "shortText", required: true },
          );
        }
        return Response.json({ title: "材料", fields });
      }
      if (path.endsWith("/activity")) return Response.json({ tasks: [], workflows: [] });
      if (path.endsWith("/materials") && init?.method === "POST") {
        const name = (init.body as File).name;
        uploadNames.push(name);
        await uploads.promise;
        return Response.json({ material: { materialId: `wbmat-${workflowId}-${name}`, name } });
      }
      if (init?.method === "DELETE") {
        released.push(path);
        return new Response(null, { status: 204 });
      }
      if (path.endsWith("/dispatch") && init?.method === "POST") {
        posts.push(JSON.parse(String(init.body)));
        if (succeeds) return Response.json({ taskId: workflowId, runId: "run" });
        return Response.json({ error: { message: "测试拒绝，保留草稿" } }, { status: 422 });
      }
      if (path.endsWith(`/tasks/${workflowId}`)) return new Promise<Response>(() => {});
      throw new Error(`Unexpected request ${path}`);
    });
    await using screen = await renderDom(<ProductApp />);
    const field = (name: string) =>
      screen.container.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[name="${name}"]`);
    const switchVersion = async (version: string) => {
      await act(() => {
        const select = screen.container.querySelector("select")!;
        select.value = version;
        select.dispatchEvent(new Event("change", { bubbles: true }));
      });
      await vi.waitFor(() =>
        expect(field("changed")?.tagName).toBe(version === "1" ? "INPUT" : "TEXTAREA"),
      );
    };
    await vi.waitFor(() => expect(field("keep")).not.toBeNull());
    await fillInput(field("keep")!, "shared input");
    await fillInput(field("changed")!, "original short text");
    await fillInput(field("removed")!, "removed text");
    await act(() => {
      for (const [label, names] of [
        ["简历", ["resume.txt"]],
        ["旧附件", ["first.txt", "second.txt"]],
      ] as const) {
        const input = screen.container.querySelector<HTMLInputElement>(
          `input[type="file"][aria-label="${label}"]`,
        )!;
        Object.defineProperty(input, "files", {
          configurable: true,
          value: names.map((name) => new File([name], name, { type: "text/plain" })),
        });
        input.dispatchEvent(new Event("change", { bubbles: true }));
      }
    });
    if (uploaded) await vi.waitFor(() => expect(uploadNames).toHaveLength(3));
    await switchVersion("2");
    expect(field("keep")?.value).toBe("shared input");
    expect(field("changed")?.value).toBe("");
    expect(field("resume")?.value).toBe("");
    expect(field("removed")).toBeNull();
    expect(screen.container.textContent).toContain("新增必填项：新增必填");
    expect(released).toEqual([]);
    await fillInput(field("changed")!, "new long text");
    await fillInput(field("resume")!, "new text, not a file");
    await fillInput(field("added")!, "new requirement");
    await switchVersion("1");
    expect(field("removed")?.value).toBe("removed text");
    expect(field("changed")?.value).toBe("original short text");
    const activeInputs = screen.container.querySelector("fieldset")!;
    for (const name of ["resume.txt", "first.txt", "second.txt"])
      expect(activeInputs.textContent).toContain(name);
    await switchVersion("2");
    expect(field("changed")?.value).toBe("new long text");
    expect(field("resume")?.value).toBe("new text, not a file");
    const retained = screen.container.querySelector("details")!;
    expect(retained?.textContent).toContain("removed text");
    expect(retained.textContent).toContain("original short text");
    for (const name of ["resume.txt", "first.txt", "second.txt"])
      expect(retained.textContent).toContain(name);
    await act(() => screen.container.querySelector("form")!.requestSubmit());
    await vi.waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toEqual({
      requestId: expect.any(String),
      input: {
        keep: "shared input",
        changed: "new long text",
        resume: "new text, not a file",
        removed: "",
        added: "new requirement",
      },
    });
    if (succeeds) {
      await vi.waitFor(() => expect(window.location.hash).toContain(`/tasks/${workflowId}`));
      if (!uploaded) expect(released).toEqual([]);
      await act(() => uploads.resolve());
      await vi.waitFor(() =>
        expect(released.map((path) => path.split("/").at(-1)).sort()).toEqual(
          ["first.txt", "resume.txt", ...(uploaded ? ["second.txt"] : [])].map(
            (name) => `wbmat-${workflowId}-${name}`,
          ),
        ),
      );
      return;
    }
    await act(() => uploads.resolve());
    await vi.waitFor(() => expect(uploadNames).toHaveLength(3));
    expect(released).toEqual([]);
    await vi.waitFor(() => expect(screen.container.textContent).toContain("测试拒绝，保留草稿"));
    for (const name of ["keep", "changed", "resume", "added"]) await fillInput(field(name)!, "");
    using confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    await act(() =>
      screen.container.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!.click(),
    );
    expect(confirm).toHaveBeenCalledOnce();
    expect(screen.container.querySelector("dialog")).not.toBeNull();
  },
);

it("replays an uncertain upload submission and retains dropped files after refusal", async () => {
  using _dialog = installDialogMethods();
  const native = await createNativeFixtures();
  const base = "#/projects/project-a/workflows/multi-file/versions/1/dispatch";
  window.history.replaceState({}, "", `/${base}`);
  const posts: unknown[] = [];
  const released: string[] = [];
  using _transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = String(input);
    if (path.endsWith("/projects/project-a"))
      return Response.json({ id: "project-a", name: "招聘", teamId: null, workDirectory: null });
    if (path.endsWith("/versions"))
      return Response.json(
        [1, 2].map((versionNumber) => ({
          ...native.version,
          workflowId: "multi-file",
          versionNumber,
        })),
      );
    if (path.endsWith("/form")) {
      const fields = [{ id: "keep", label: "保留", kind: "file", required: true }];
      if (path.includes("/1/"))
        fields.unshift({ id: "drop", label: "移除", kind: "file", required: true });
      return Response.json({ title: "材料", fields });
    }
    if (path.endsWith("/activity")) return Response.json({ tasks: [], workflows: [] });
    if (path.endsWith("/materials") && init?.method === "POST") {
      const name = (init.body as File).name;
      return Response.json({ material: { materialId: `wbmat-${name}`, name } });
    }
    if (init?.method === "DELETE") {
      released.push(path.split("/").at(-1)!);
      return new Response(null, { status: 204 });
    }
    if (path.endsWith("/dispatch") && init?.method === "POST") {
      posts.push(JSON.parse(String(init.body)));
      if (posts.length === 1) throw new TypeError("Connection lost");
      if (posts.length === 2)
        return Response.json({ error: { message: "派发被拒绝" } }, { status: 422 });
      return Response.json({ taskId: "multi-file-task", runId: "run" });
    }
    if (path.endsWith("/tasks/multi-file-task")) return new Promise<Response>(() => {});
    throw new Error(`Unexpected request ${path}`);
  });
  {
    await using screen = await renderDom(<ProductApp />);
    const inputs = () =>
      screen.container.querySelectorAll<HTMLInputElement>('input[type="file"][multiple]');
    await vi.waitFor(() => expect(inputs()).toHaveLength(2));
    await act(() => {
      for (const [index, names] of [
        ["drop-one.txt", "drop-two.txt"],
        ["keep-one.txt", "keep-two.txt"],
      ].entries()) {
        const input = inputs()[index]!;
        Object.defineProperty(input, "files", {
          configurable: true,
          value: names.map((name) => new File([name], name, { type: "text/plain" })),
        });
        input.dispatchEvent(new Event("change", { bubbles: true }));
      }
    });
    await act(() => screen.container.querySelector("form")!.requestSubmit());
    await vi.waitFor(() => expect(screen.container.textContent).toContain("Connection lost"));
    const storageKey = Array.from({ length: sessionStorage.length }, (_, i) =>
      sessionStorage.key(i),
    ).find((key) => key?.includes('"multi-file"'))!;
    expect(JSON.parse(sessionStorage.getItem(storageKey)!)?.uploads).toMatchObject({
      drop: [{ materialId: "wbmat-drop-one.txt" }, { materialId: "wbmat-drop-two.txt" }],
      keep: [{ materialId: "wbmat-keep-one.txt" }, { materialId: "wbmat-keep-two.txt" }],
    });
  }
  await using screen = await renderDom(<ProductApp />);
  const submit = () => act(() => screen.container.querySelector("form")!.requestSubmit());
  await vi.waitFor(() => expect(screen.container.textContent).toContain("重试本次派发"));
  expect(released).toEqual([]);
  await submit();
  await vi.waitFor(() => expect(screen.container.textContent).toContain("派发被拒绝"));
  expect(posts[1]).toEqual(posts[0]);
  const select = screen.container.querySelector("select")!;
  await act(() => {
    select.value = "2";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await vi.waitFor(() =>
    expect(
      screen.container.querySelectorAll('input[type="file"][multiple]:not(:disabled)'),
    ).toHaveLength(1),
  );
  expect(released).toEqual([]);
  expect(screen.container.querySelector("details")?.textContent).toContain("drop-two.txt");
  expect(screen.container.textContent).toContain("keep-two.txt");
  const remove = screen.container.querySelector<HTMLButtonElement>(
    'button[aria-label="移除 keep-one.txt"]',
  )!;
  await act(() => remove.click());
  await vi.waitFor(() => expect(screen.container.textContent).not.toContain("keep-one.txt"));
  expect(released).toContain("wbmat-keep-one.txt");
  await submit();
  await vi.waitFor(() => expect(window.location.hash).toContain("/tasks/multi-file-task"));
  expect(posts[2]).toMatchObject({
    input: { keep: "wbmat-keep-two.txt" },
    materialIds: ["wbmat-keep-two.txt"],
  });
  expect(released.sort()).toEqual([
    "wbmat-drop-one.txt",
    "wbmat-drop-two.txt",
    "wbmat-keep-one.txt",
  ]);
});

it.each(["envelope", "legacy scalar", "legacy field bindings"])(
  "preserves uploads referenced by another pending version or the successful replay (%s)",
  async (shape) => {
    using _dialog = installDialogMethods();
    const native = await createNativeFixtures();
    const workflowId = `concurrent-${shape.replaceAll(" ", "-")}`;
    const base = `#/projects/project-a/workflows/${workflowId}/versions`;
    const draftKey = `workbench:manual-dispatch:${JSON.stringify(["browser", "project-a", workflowId, "1"])}`;
    const materialId = (name: string) => `wbmat-${workflowId}-${name}`;
    window.history.replaceState({}, "", `/${base}/1/dispatch`);
    const released: string[] = [];
    const posts: unknown[] = [];
    using _transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const path = String(input);
      if (path.endsWith("/projects/project-a"))
        return Response.json({ id: "project-a", name: "招聘", teamId: null, workDirectory: null });
      if (path.endsWith("/versions"))
        return Response.json(
          [1, 2, 3].map((versionNumber) => ({ ...native.version, workflowId, versionNumber })),
        );
      if (path.endsWith("/form"))
        return Response.json({
          title: "材料",
          fields: [{ id: path.includes("/2/") ? "keep" : "drop", label: "附件", kind: "file" }],
        });
      if (path.endsWith("/activity")) return Response.json({ tasks: [], workflows: [] });
      if (path.endsWith("/materials") && init?.method === "POST") {
        const name = (init.body as File).name;
        return Response.json({ material: { materialId: materialId(name), name } });
      }
      if (init?.method === "DELETE") {
        released.push(path.split("/").at(-1)!);
        return new Response(null, { status: 204 });
      }
      if (path.endsWith("/dispatch") && init?.method === "POST") {
        posts.push(JSON.parse(String(init.body)));
        return Response.json({ taskId: workflowId, runId: "run" });
      }
      if (path.endsWith(`/tasks/${workflowId}`)) return new Promise<Response>(() => {});
      throw new Error(`Unexpected request ${path}`);
    });
    await using screen = await renderDom(<ProductApp />);
    const picker = () => screen.container.querySelector<HTMLInputElement>('input[type="file"]')!;
    await vi.waitFor(() => expect(picker()).not.toBeNull());
    await act(() => {
      Object.defineProperty(picker(), "files", {
        value: ["pending.txt", "shared.txt", "exclusive.txt"].map(
          (name) => new File([name], name, { type: "text/plain" }),
        ),
      });
      picker().dispatchEvent(new Event("change", { bubbles: true }));
    });
    await vi.waitFor(() =>
      expect(screen.container.querySelectorAll(".text-success")).toHaveLength(3),
    );
    const pending = {
      requestId: `pending-${workflowId}`,
      input: { drop: shape === "legacy field bindings" ? "" : materialId("pending.txt") },
      ...(shape === "envelope" ? { materialIds: [materialId("pending.txt")] } : {}),
      ...(shape === "legacy field bindings"
        ? { fieldMaterialIds: { drop: [materialId("pending.txt")] } }
        : {}),
    };
    sessionStorage.setItem(
      draftKey,
      JSON.stringify(shape === "envelope" ? { submission: pending, uploads: {} } : pending),
    );
    const replay = {
      requestId: `replay-${workflowId}`,
      input: { keep: materialId("shared.txt") },
      materialIds: [materialId("shared.txt")],
    };
    sessionStorage.setItem(
      `${draftKey}:2`,
      JSON.stringify({
        submission: replay,
        uploads: { keep: [{ materialId: materialId("shared.txt"), name: "shared.txt" }] },
      }),
    );
    await act(() => {
      window.location.hash = `${base}/2/dispatch?fromVersion=1`;
    });
    await vi.waitFor(() => expect(screen.container.textContent).toContain("重试本次派发"));
    expect(released).toEqual([]);
    await act(() => {
      window.location.hash = `${base}/3/dispatch?fromVersion=1`;
    });
    await vi.waitFor(() =>
      expect(screen.container.querySelectorAll(".text-success")).toHaveLength(2),
    );
    expect(screen.container.querySelector("fieldset")?.textContent).not.toContain("pending.txt");
    await act(() => {
      window.location.hash = `${base}/2/dispatch?fromVersion=1`;
    });
    await vi.waitFor(() => expect(screen.container.textContent).toContain("重试本次派发"));
    await act(() => screen.container.querySelector("form")!.requestSubmit());
    await vi.waitFor(() => expect(window.location.hash).toContain(`/tasks/${workflowId}`));
    expect(posts).toEqual([replay]);
    expect(released).toEqual([materialId("exclusive.txt")]);
    expect(sessionStorage.getItem(`${draftKey}:2`)).toBeNull();
    expect(JSON.parse(sessionStorage.getItem(draftKey)!)).toEqual(
      shape === "envelope" ? { submission: pending, uploads: {} } : pending,
    );
    await act(() => {
      window.location.hash = `${base}/1/dispatch`;
    });
    await vi.waitFor(() => expect(screen.container.textContent).toContain("重试本次派发"));
    await act(() => screen.container.querySelector("form")!.requestSubmit());
    await vi.waitFor(() => expect(posts).toEqual([replay, pending]));
    expect(released).toEqual([materialId("exclusive.txt")]);
  },
);

it("recovers the same uncertain dispatch after leaving and reopening the pinned form", async () => {
  using _dialog = installDialogMethods();
  window.history.replaceState({}, "", "/#/projects/project-a/workflows/hiring/versions/3/dispatch");
  const submissions: unknown[] = [];
  using _transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = String(input);
    if (path.endsWith("/projects/project-a"))
      return Response.json({ id: "project-a", name: "招聘", teamId: null, workDirectory: null });
    if (path.endsWith("/versions/3/form"))
      return Response.json({
        title: "审核简历",
        description: "",
        fields: [{ id: "role", label: "招聘岗位", kind: "shortText", required: true, help: "" }],
      });
    if (path.endsWith("/versions")) return Response.json([]);
    if (path.endsWith("/activity")) return Response.json({ tasks: [], workflows: [] });
    if (path.endsWith("/versions/3/dispatch") && init?.method === "POST") {
      submissions.push(JSON.parse(String(init.body)));
      if (submissions.length === 1) throw new TypeError("Dispatch connection lost");
      return Response.json({ taskId: "recovered", runId: "run-recovered" });
    }
    if (path.endsWith("/tasks/recovered")) return new Promise<Response>(() => {});
    throw new Error(`Unexpected request ${path}`);
  });
  {
    await using screen = await renderDom(<ProductApp />);
    await vi.waitFor(() =>
      expect(screen.container.querySelector('input[name="role"]')).not.toBeNull(),
    );
    await fillInput(
      screen.container.querySelector<HTMLInputElement>('input[name="role"]')!,
      "开发岗位",
    );
    await act(() => screen.container.querySelector("form")!.requestSubmit());
    await vi.waitFor(() =>
      expect(screen.container.textContent).toContain("Dispatch connection lost"),
    );
  }
  await using screen = await renderDom(<ProductApp />);
  await vi.waitFor(() =>
    expect(screen.container.querySelector<HTMLInputElement>('input[name="role"]')?.value).toBe(
      "开发岗位",
    ),
  );
  expect(screen.container.querySelector('input[name="role"]')?.matches(":disabled")).toBe(true);
  await act(() => screen.container.querySelector("form")!.requestSubmit());
  await vi.waitFor(() => expect(submissions).toHaveLength(2));
  expect(submissions[1]).toEqual(submissions[0]);
  await vi.waitFor(() => expect(window.location.hash).toBe("#/projects/project-a/tasks/recovered"));
});

it.each([false, true])(
  "resolves first-dispatch recovery after session rotation (refused: %s)",
  async (refused) => {
    using _dialog = installDialogMethods();
    const native = await createNativeFixtures();
    const base = "#/projects/first-replay/workflows/resume/versions/draft";
    window.history.replaceState({}, "", `/${base}/dispatch`);
    let sessionId = "session-original";
    let requestReplayScope = "scope-original";
    const submissions: unknown[] = [];
    using _transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const path = String(input);
      if (path === "/api/auth/session")
        return Response.json({ authenticated: true, sessionId, requestReplayScope });
      if (path.endsWith("/projects/first-replay"))
        return Response.json({
          id: "first-replay",
          name: "Project",
          teamId: null,
          workDirectory: null,
        });
      if (path.endsWith("/agents")) return Response.json(await native.agents.getSnapshot());
      if (path.endsWith("/workflows/resume"))
        return Response.json({
          project: { id: "first-replay", name: "Project" },
          draft: { ...native.draft, status: "confirmed", lastConfirmedVersionNumber: 1 },
          teamGraph: native.graph,
          versions: [native.version],
        });
      if (path.endsWith("/versions/1")) return Response.json(native.version);
      if (path.endsWith("/first-dispatch")) {
        if (init?.method === "POST") {
          expect(new Headers(init.headers).get("x-t3-request-replay-scope")).toBe("scope-original");
          submissions.push(JSON.parse(String(init.body)));
          if (submissions.length === 1) throw new TypeError("Lost dispatch response");
          if (refused)
            return Response.json(
              { error: { code: "dispatch.draft.changed", message: "Draft already confirmed" } },
              { status: 409 },
            );
          return Response.json({ taskId: "recovered-first", runId: "original-run" });
        }
        return Response.json({
          draftRevision: submissions.length ? 8 : 7,
          versionNumber: 1,
          confirmed: submissions.length > 0,
          structureProblems: [],
          deliverable: "Result",
          steps: [],
          materials: [],
          form: {
            title: "Work",
            fields: [{ id: "role", label: "Role", kind: "shortText", required: true }],
          },
        });
      }
      return new Promise<Response>(() => {});
    });
    async function open() {
      const initial = await getInitialSession();
      return renderDom(
        <WorkbenchSession initial={initial}>
          <ProductApp />
        </WorkbenchSession>,
      );
    }
    {
      await using screen = await open();
      const field = () => screen.container.querySelector<HTMLInputElement>('input[name="role"]')!;
      await vi.waitFor(() => expect(field()).toBeTruthy());
      await fillInput(field(), "Original role");
      await act(() => screen.container.querySelector("form")!.requestSubmit());
      await vi.waitFor(() =>
        expect(screen.container.textContent).toContain("Lost dispatch response"),
      );
    }
    sessionId = "session-foreign";
    requestReplayScope = "scope-foreign";
    {
      await using screen = await open();
      await vi.waitFor(() => expect(screen.container.textContent).toContain("草稿已确认"));
      expect(screen.container.querySelector('input[name="role"]')).toBeNull();
      expect(submissions).toHaveLength(1);
    }
    sessionId = "session-rotated";
    requestReplayScope = "scope-original";
    window.history.replaceState({}, "", `/${base}`);
    await using screen = await open();
    const dispatch = () =>
      [...screen.container.querySelectorAll<HTMLButtonElement>(".wb-workflow-editor button")].find(
        (button) => button.textContent === "用此流程派发",
      );
    await vi.waitFor(() => expect(dispatch()).toBeDefined());
    await act(() => dispatch()!.click());
    await vi.waitFor(() => expect(screen.container.textContent).toContain("重试本次派发"));
    const field = screen.container.querySelector<HTMLInputElement>('input[name="role"]')!;
    expect(field.value).toBe("Original role");
    expect(field.matches(":disabled")).toBe(true);
    await act(() =>
      screen.container
        .querySelector<HTMLFormElement>(".product-dispatch-modal form")!
        .requestSubmit(),
    );
    if (refused) {
      const dialog = screen.container.querySelector(".product-dispatch-modal")!;
      await vi.waitFor(() => expect(dialog.textContent).toContain("Draft already confirmed"));
      expect(dialog.querySelector("form")).toBeNull();
    } else {
      await vi.waitFor(() =>
        expect(window.location.hash).toBe("#/projects/first-replay/tasks/recovered-first"),
      );
    }
    expect(submissions[1]).toEqual(submissions[0]);
    expect(submissions[0]).toMatchObject({ draftRevision: 7, input: { role: "Original role" } });
    expect(Object.keys(sessionStorage).some((key) => key.includes('"first-replay"'))).toBe(false);
  },
);
