import { act } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { fillInput, renderDom } from "../../test/renderDom";
import { ProductApp } from "./ProductApp";

it("keeps the workflow description and successful uploads when one attachment fails", async () => {
  window.history.replaceState({}, "", "/#/projects/composer/new-workflow");
  const project = { id: "composer", name: "招聘", teamId: null, workDirectory: null };
  const attempts: unknown[] = [];
  const uploaded: string[] = [];
  using _transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = String(input);
    if (path.endsWith("/projects/composer")) return Response.json(project);
    if (path.endsWith("/materials") && init?.method === "POST") {
      const name = (init.body as File).name;
      uploaded.push(name);
      if (name === "broken.txt")
        return Response.json({ error: { message: "文件上传失败" } }, { status: 400 });
      return Response.json({ material: { materialId: name, name } });
    }
    if (path.endsWith("/workflows") && init?.method === "POST") {
      attempts.push(JSON.parse(String(init.body)));
      if (attempts.length === 1) throw new TypeError("Connection lost");
      return Response.json({ ok: true, value: { id: "saved-draft", revision: 1 } });
    }
    if (path.endsWith("/workflows/saved-draft") || path.endsWith("/agents"))
      return new Promise<Response>(() => {});
    throw new Error(`Unexpected request ${path}`);
  });
  await using screen = await renderDom(<ProductApp />);
  const field = () => screen.container.querySelector("textarea")!;
  const submit = () => act(() => screen.container.querySelector("form")!.requestSubmit());
  const pick = (input: HTMLInputElement, names: string[]) =>
    act(() => {
      Object.defineProperty(input, "files", {
        configurable: true,
        value: names.map((name) => new File([name], name, { type: "text/plain" })),
      });
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
  await vi.waitFor(() => expect(field()).not.toBeNull());
  await act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      field(),
      "审核简历",
    );
    field().dispatchEvent(new Event("input", { bubbles: true }));
  });
  await pick(screen.container.querySelector('input[aria-label="添加附件"]')!, [
    "good.txt",
    "broken.txt",
  ]);
  expect(screen.container.textContent).toContain("已选 2 份文件");
  await submit();
  await vi.waitFor(() => expect(screen.container.textContent).toContain("文件上传失败"));
  const failedRow = [...screen.container.querySelectorAll(".product-attachments li")].find((row) =>
    row.textContent?.includes("文件上传失败"),
  );
  expect(failedRow?.textContent).toContain("broken.txt");
  expect(attempts).toHaveLength(0);
  expect(field().value).toBe("审核简历");
  await pick(screen.container.querySelector('input[aria-label="替换 broken.txt"]')!, ["fixed.txt"]);
  expect(screen.container.textContent).not.toContain("broken.txt");
  await submit();
  await vi.waitFor(() => expect(screen.container.textContent).toContain("Connection lost"));
  await submit();
  await vi.waitFor(() =>
    expect(window.location.hash).toContain("/workflows/saved-draft/versions/draft"),
  );
  expect(attempts[0]).toMatchObject({
    description: "审核简历",
    materials: [
      { id: "good.txt", fileName: "good.txt" },
      { id: "fixed.txt", fileName: "fixed.txt" },
    ],
  });
  expect(attempts[1]).toEqual(attempts[0]);
  expect(uploaded).toEqual(["good.txt", "broken.txt", "fixed.txt"]);
});

describe("product create and recovery flow", () => {
  it("keeps a failed save editable, retries with the same request ID, reads back and survives a remount", async () => {
    window.history.replaceState({}, "", "/workbench#/projects/new");
    const saved = { id: "saved-project", name: "研发运营", teamId: null, workDirectory: null };
    const attempts: unknown[] = [];
    using transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const path = String(input);
      if (path === "/api/workbench/teams") return Response.json({ teams: [] });
      if (init?.method === "POST" && path === "/api/workbench/projects") {
        attempts.push(JSON.parse(String(init.body)));
        return attempts.length === 1
          ? Response.json(
              { error: { code: "internal_error", message: "存储暂不可用" } },
              { status: 503 },
            )
          : Response.json(saved, { status: 201 });
      }
      if (path === "/api/workbench/projects/saved-project") return Response.json(saved);
      throw new Error(`Unexpected HTTP request ${path}`);
    });
    {
      await using screen = await renderDom(<ProductApp />);
      await vi.waitFor(() =>
        expect(screen.container.querySelector("h1")?.textContent).toBe("新建项目"),
      );
      await fillInput(
        screen.container.querySelector<HTMLInputElement>('input[name="name"]')!,
        "研发运营",
      );
      await act(() => screen.container.querySelector("form")!.requestSubmit());
      await vi.waitFor(() =>
        expect(screen.container.querySelector('[role="alert"]')?.textContent).toContain(
          "存储暂不可用",
        ),
      );
      expect(screen.container.querySelector<HTMLInputElement>('input[name="name"]')!.value).toBe(
        "研发运营",
      );
      await act(() => screen.container.querySelector("form")!.requestSubmit());
      await vi.waitFor(() =>
        expect(screen.container.querySelector("h1")?.textContent).toBe("研发运营"),
      );
      expect(window.location.hash).toBe("#/projects/saved-project");
      expect(attempts).toHaveLength(2);
      expect(attempts[0]).toEqual(attempts[1]);
      expect(attempts[0]).toMatchObject({ name: "研发运营", teamId: null, workDirectory: null });
    }
    await using refreshed = await renderDom(<ProductApp />);
    await vi.waitFor(() =>
      expect(refreshed.container.querySelector("h1")?.textContent).toBe("研发运营"),
    );
    expect(transport).toHaveBeenCalledWith(
      "/api/workbench/projects/saved-project",
      expect.objectContaining({ credentials: "same-origin" }),
    );
    window.history.replaceState({}, "", "/workbench");
  });

  it("protects an unsaved project when navigating to team home", async () => {
    window.history.replaceState({}, "", "/workbench#/projects/new");
    using _transport = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => Response.json({ teams: [] }));
    using confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    await using screen = await renderDom(<ProductApp />);
    await vi.waitFor(() => expect(screen.container.querySelector("form")).not.toBeNull());
    await fillInput(
      screen.container.querySelector<HTMLInputElement>('input[name="name"]')!,
      "未保存项目",
    );
    await act(() =>
      screen.container.querySelector<HTMLAnchorElement>('[aria-label="团队首页"]')!.click(),
    );
    expect(confirm).toHaveBeenCalled();
    expect(screen.container.querySelector<HTMLInputElement>('input[name="name"]')!.value).toBe(
      "未保存项目",
    );
    window.history.replaceState({}, "", "/workbench");
  });
});
