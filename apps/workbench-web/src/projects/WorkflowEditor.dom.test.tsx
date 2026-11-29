import { act } from "react";
import { expect, it, vi } from "vite-plus/test";

import { fillInput, renderDom } from "../../test/renderDom";
import { createNativeFixtures } from "../../test/visual/nativeFixtures";
import { ProductApp } from "./ProductApp";

it("recovers committed generation through draft reload without repeating generation or accepting stale edits", async () => {
  const fixture = await createNativeFixtures();
  let draft = { ...fixture.draft, status: "draft" as const };
  let generations = 0;
  let reloads = 0;
  let saves = 0;
  const project = { id: "project-a", name: "招聘", teamId: null, workDirectory: null };
  window.history.replaceState({}, "", "/#/projects/project-a/workflows/resume/versions/draft");
  using _transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = String(input);
    if (path.endsWith("/projects/project-a")) return Response.json(project);
    if (path.endsWith("/teams")) return Response.json({ teams: [] });
    if (path.endsWith("/agents")) return Response.json(await fixture.agents.getSnapshot());
    if (path.endsWith("/generate") && init?.method === "POST") {
      generations++;
      draft = {
        ...draft,
        revision: draft.revision + 1,
        steps: draft.steps.map((step, index) =>
          index === 0 ? { ...step, title: "已生成的新步骤" } : step,
        ),
      };
      return Response.json({ ok: true, value: draft.steps.map((step) => step.id) });
    }
    if (path.endsWith("/workflows/resume")) {
      if (init?.method === "PUT") {
        saves++;
        expect(JSON.parse(String(init.body)).draft.revision).toBe(draft.revision);
        draft = { ...draft, revision: draft.revision + 1 };
        return Response.json({ ok: true, value: draft });
      }
      if (generations && ++reloads <= 2)
        return Response.json({ error: { message: "draft read unavailable" } }, { status: 503 });
      return Response.json({
        project,
        draft,
        teamGraph: fixture.graph,
        versions: [fixture.version],
      });
    }
    return Response.json({}, { status: 404 });
  });
  using _confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
  try {
    await using screen = await renderDom(<ProductApp />);
    const editorButton = (label: string) =>
      [...screen.container.querySelectorAll<HTMLButtonElement>(".wb-workflow-editor button")].find(
        (button) => button.textContent === label,
      );
    const name = () => screen.container.querySelector<HTMLInputElement>(".wb-form-grid input");
    await vi.waitFor(() => expect(editorButton("重新生成草稿")).toBeDefined());
    await act(() => editorButton("重新生成草稿")!.click());
    await vi.waitFor(() =>
      expect(screen.container.textContent).toContain("步骤已生成，但未能读取最新草稿"),
    );
    expect(name()?.disabled).toBe(true);
    for (const label of ["保存草稿", "只确认工作流", "继续首次派发", "重新生成草稿"])
      expect(editorButton(label)?.disabled).toBe(true);
    expect(screen.container.textContent).not.toContain("已生成的新步骤");
    await act(() => editorButton("重新读取草稿")!.click());
    await vi.waitFor(() => expect(reloads).toBe(2));
    expect(name()?.disabled).toBe(true);
    await act(() => editorButton("重新读取草稿")!.click());
    await vi.waitFor(() => expect(screen.container.textContent).toContain("已生成的新步骤"));
    expect(name()?.disabled).toBe(false);
    expect(editorButton("重新读取草稿")).toBeUndefined();
    expect(editorButton("保存草稿")?.disabled).toBe(false);
    await act(() => editorButton("保存草稿")!.click());
    await vi.waitFor(() => expect(saves).toBe(1));
    expect(generations).toBe(1);
    expect(reloads).toBe(3);
  } finally {
    window.history.replaceState({}, "", "/");
  }
});

it("opens the pinned workflow without editing, and guards navigation from an explicit revision", async () => {
  const fixture = await createNativeFixtures();
  let draft = fixture.draft;
  let revisions = 0;
  const project = { id: "project-a", name: "招聘", teamId: null, workDirectory: null };
  const inspect = "#/projects/project-a/workflows/resume/versions/1";
  const edit = "#/projects/project-a/workflows/resume/versions/draft";
  const selected = "#/projects/project-a?workflow=resume&version=draft";
  window.history.replaceState({}, "", `/${inspect}`);
  using _transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = String(input);
    if (path.endsWith("/projects/project-a")) return Response.json(project);
    if (path.endsWith("/teams")) return Response.json({ teams: [] });
    if (path.endsWith("/agents")) return Response.json(await fixture.agents.getSnapshot());
    if (path.endsWith("/activity"))
      return Response.json({
        ...fixture.activity,
        workflows: [
          ...fixture.activity.workflows,
          {
            id: "resume",
            version: "draft",
            name: draft.name,
            description: draft.description,
            state: "draft",
          },
        ],
      });
    if (path.endsWith("/workflows/resume"))
      return Response.json({
        project,
        draft,
        teamGraph: fixture.graph,
        versions: [fixture.version],
      });
    if (path.endsWith("/versions/1")) return Response.json(fixture.version);
    if (path.endsWith("/revisions") && init?.method === "POST") {
      revisions++;
      draft = { ...draft, status: "draft", revision: draft.revision + 1, baseVersionNumber: 1 };
      return Response.json(draft);
    }
    return Response.json({}, { status: 404 });
  });
  using confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  try {
    await using screen = await renderDom(<ProductApp />);
    const name = () => screen.container.querySelector<HTMLInputElement>(".wb-form-grid input");
    const editorButton = (label: string) =>
      [...screen.container.querySelectorAll<HTMLButtonElement>(".wb-workflow-editor button")].find(
        (button) => button.textContent === label,
      );
    await vi.waitFor(() => expect(name()?.readOnly).toBe(true));
    expect(revisions).toBe(0);
    expect(editorButton("保存草稿")).toBeUndefined();
    await act(() => editorButton("编辑流程")!.click());
    await vi.waitFor(() => {
      expect(window.location.hash).toBe(edit);
      expect(name()?.readOnly).toBe(false);
    });
    expect(revisions).toBe(1);
    await fillInput(name()!, "未保存的流程名称");
    await act(() =>
      screen.container.querySelector<HTMLAnchorElement>('[aria-label="团队首页"]')!.click(),
    );
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(window.location.hash).toBe(edit);
    const unload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(true);
    const denied = Promise.withResolvers<void>();
    confirm.mockImplementationOnce(() => {
      denied.resolve();
      return false;
    });
    await act(async () => {
      window.location.hash = inspect;
      await denied.promise;
    });
    expect(window.location.hash).toBe(edit);
    expect(name()?.value).toBe("未保存的流程名称");
    confirm.mockReturnValue(true);
    await act(() => editorButton("返回项目详情")!.click());
    await vi.waitFor(() => {
      expect(window.location.hash).toBe(selected);
      const card = screen.container.querySelector('article[aria-current="true"]');
      expect(card?.textContent).toContain(draft.name);
      expect(document.activeElement).toBe(card);
    });
    expect(confirm).toHaveBeenCalledTimes(3);
  } finally {
    window.history.replaceState({}, "", "/");
  }
});
