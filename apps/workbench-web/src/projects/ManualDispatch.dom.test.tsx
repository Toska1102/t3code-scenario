import { act } from "react";
import { expect, it, vi } from "vite-plus/test";

import { fillInput, renderDom } from "../../test/renderDom";
import { ProductApp } from "./ProductApp";

it("dispatches a pinned version and retries an uncertain submission without changing its request ID", async () => {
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
      return Response.json({ material: { materialId: "wbmat-durable", name: "resume.txt" } });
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
  await act(() => {
    const input = screen.container.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, "files", { configurable: true, value: [file] });
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await vi.waitFor(() => expect(screen.container.textContent).toContain("已附上"));
  expect(screen.container.textContent).toContain("同版本任务");
  expect(screen.container.textContent).not.toContain("其他版本任务");
  await act(() => screen.container.querySelector("form")!.requestSubmit());
  await vi.waitFor(() => expect(submissions).toHaveLength(1));
  expect(uploads).toEqual([{ body: file, key: expect.any(String) }]);
  expect(submissions[0]).toMatchObject({
    input: { resume: "wbmat-durable" },
    materialIds: ["wbmat-durable"],
  });
});

it("recovers the same uncertain dispatch after leaving and reopening the pinned form", async () => {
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
