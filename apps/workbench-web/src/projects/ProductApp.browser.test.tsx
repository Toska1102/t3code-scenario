import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { ProductApp } from "./ProductApp";

const team = { id: "team-a", name: "研究团队", description: "真实团队说明" };
const project = { id: "project-a", name: "研究项目", teamId: "team-a", workDirectory: null };

function serveProduct(initialized = true) {
  let teams = initialized ? [team] : [];
  const projects = initialized ? [project] : [];
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = String(input);
    if (path === "/api/workbench/teams") {
      if (init?.method === "POST") {
        teams = [team];
        return Response.json(team, { status: 201 });
      }
      return Response.json({ teams });
    }
    if (path.startsWith("/api/workbench/projects?") || path === "/api/workbench/projects")
      return Response.json({ projects });
    if (path === "/api/workbench/projects/project-a") return Response.json(project);
    if (path === "/api/workbench/summary")
      return Response.json({ teams: teams.length, projects: projects.length, tasks: 0 });
    return Response.json(
      { error: { code: "not_found", message: "服务尚未挂载" } },
      { status: 404 },
    );
  });
}

describe("integrated product front door", () => {
  it("offers team creation as the only action on a fresh overview", async () => {
    using _transport = serveProduct(false);
    await using screen = await render(<ProductApp />);
    await expect.element(screen.getByRole("heading", { name: "还没有团队" })).toBeVisible();
    await expect.element(screen.getByRole("main").getByRole("link")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "新建团队" }));
    await userEvent.fill(screen.getByRole("textbox", { name: "团队名称 *" }), team.name);
    await userEvent.click(screen.getByRole("button", { name: "保存", exact: true }));
    await expect.element(screen.getByRole("heading", { name: team.name })).toBeVisible();
    await expect.element(screen.getByRole("link", { name: "查看项目 →" })).toBeVisible();
  });

  it("opens a live team project list and detail instead of the demo task", async () => {
    using transport = serveProduct();
    await using screen = await render(<ProductApp />);
    await expect.element(screen.getByRole("heading", { name: "团队总览" })).toBeVisible();
    await expect.element(screen.getByText("真实团队说明")).toBeVisible();
    await userEvent.click(screen.getByRole("link", { name: "查看项目 →" }));
    await expect.element(screen.getByRole("heading", { name: "研究团队的项目" })).toBeVisible();
    await userEvent.click(screen.getByRole("link", { name: "研究项目" }));
    await expect
      .element(screen.getByRole("heading", { name: "研究项目", exact: true }))
      .toBeVisible();
    await expect.element(screen.getByRole("button", { name: "项目设置" })).toBeVisible();
    expect(transport).not.toHaveBeenCalledWith(
      expect.stringContaining("task-025"),
      expect.anything(),
    );
  });
});
