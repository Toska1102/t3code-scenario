import { getByRole, within } from "@testing-library/dom";
import { act } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { fillInput, renderDom } from "../../test/renderDom";
import { WorkbenchSession, getInitialSession } from "../WorkbenchSession";
import { ProductApp } from "./ProductApp";

it("returns a project opened from the team overview to the unassigned list and keeps working empty-state actions", async () => {
  window.history.replaceState({}, "", "/workbench#/");
  const unassigned = {
    id: "loose",
    name: "未分配项目",
    teamId: null,
    workDirectory: null,
    taskCount: 0,
    workflowCount: 0,
  };
  const assigned = { ...unassigned, id: "assigned", name: "已分配项目", teamId: "team-a" };
  using _transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const path = String(input);
    if (path.endsWith("/teams")) return Response.json({ teams: [{ id: "team-a", name: "研发" }] });
    if (path.endsWith("/summary")) return Response.json({ teams: 1, projects: 2, tasks: 0 });
    if (path.endsWith("/projects")) return Response.json({ projects: [unassigned, assigned] });
    if (path.endsWith("/projects?unassigned=true"))
      return Response.json({ projects: [unassigned] });
    if (path.endsWith("/projects/loose")) return Response.json(unassigned);
    if (path.endsWith("/activity")) return Response.json({ tasks: [], workflows: [] });
    throw new Error(`Unexpected HTTP request ${path}`);
  });
  await using screen = await renderDom(<ProductApp />);
  const byRole = (role: string, name: string) => getByRole(screen.container, role, { name });
  const click = (role: string, name: string) => act(() => byRole(role, name).click());
  await vi.waitFor(() => expect(byRole("link", "未分配项目")).toBeTruthy());
  await click("link", "未分配项目");
  await vi.waitFor(() => {
    // Project settings lives on the project page, not inside the task rail.
    expect(
      within(byRole("region", "项目任务")).queryByRole("button", { name: "项目设置" }),
    ).toBeNull();
    expect(screen.container.textContent).not.toContain("任务工作流");
  });
  await click("link", "返回项目列表");
  await vi.waitFor(() => expect(byRole("link", "未分配项目")).toBeTruthy());
  expect(window.location.hash).toBe("#/projects?unassigned=true");
  expect(screen.container.textContent).not.toContain("已分配项目");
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

  it("explains the impact on new tasks before saving a team and directory change", async () => {
    window.history.replaceState({}, "", "/workbench#/projects/project-a/settings");
    const project = { id: "project-a", name: "研发", teamId: "team-a", workDirectory: "/old" };
    let saved = project;
    using _transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const path = String(input);
      if (path.endsWith("/teams"))
        return Response.json({
          teams: [
            { id: "team-a", name: "原团队" },
            { id: "team-b", name: "新团队" },
          ],
        });
      if (path.endsWith("/activity")) return Response.json({ tasks: [], workflows: [] });
      if (path.endsWith("/projects/project-a")) {
        if (init?.method === "PUT") saved = { ...saved, ...JSON.parse(String(init.body)) };
        return Response.json(saved);
      }
      throw new Error(`Unexpected HTTP request ${path}`);
    });
    await using screen = await renderDom(<ProductApp />);
    const team = () => screen.container.querySelector<HTMLSelectElement>('select[name="teamId"]')!;
    await vi.waitFor(() => expect(team()).not.toBeNull());
    await act(() => {
      team().value = "team-b";
      team().dispatchEvent(new Event("change", { bubbles: true }));
    });
    await fillInput(
      screen.container.querySelector<HTMLInputElement>('input[name="workDirectory"]')!,
      "/new",
    );
    expect(screen.container.textContent).toContain("新任务将使用新团队");
    expect(screen.container.textContent).toContain("新任务将使用新的本地工作目录");
    expect(screen.container.textContent).toContain("已派发任务保留其运行快照");
    await act(() => screen.container.querySelector("form")!.requestSubmit());
    await vi.waitFor(() => expect(window.location.hash).toBe("#/projects/project-a"));
    expect(saved).toEqual({ ...project, teamId: "team-b", workDirectory: "/new" });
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
