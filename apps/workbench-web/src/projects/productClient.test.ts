import { describe, expect, it, vi } from "vite-plus/test";

import { createProductClient } from "./productClient";

describe("product HTTP boundary", () => {
  it("uses the desktop-managed backend and bearer session in the bundled renderer", async () => {
    const transport = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ teams: [] }));
    using _globals = {
      [Symbol.dispose]: () => vi.unstubAllGlobals(),
    };
    vi.stubGlobal("fetch", transport);
    vi.stubGlobal("window", {
      desktopBridge: {
        getLocalEnvironmentBootstraps: () => [
          { id: "primary", httpBaseUrl: "http://127.0.0.1:4773/" },
        ],
        getLocalEnvironmentBearerToken: async () => "desktop-session",
      },
    });
    await createProductClient().teams();
    expect(transport).toHaveBeenCalledWith(
      "http://127.0.0.1:4773/api/workbench/teams",
      expect.objectContaining({
        credentials: "omit",
        headers: expect.any(Headers),
      }),
    );
    expect(new Headers(transport.mock.calls[0]?.[1]?.headers).get("authorization")).toBe(
      "Bearer desktop-session",
    );
  });

  it("loads project activity with session credentials, project scope and cancellation, never a client actor", async () => {
    const transport = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ tasks: [], workflows: [] }));
    const client = createProductClient(transport);
    const controller = new AbortController();
    expect(await client.projectActivity("project/a", controller.signal)).toEqual({
      tasks: [],
      workflows: [],
    });
    expect(transport).toHaveBeenCalledExactlyOnceWith(
      "/api/workbench/projects/project%2Fa/activity",
      {
        credentials: "same-origin",
        cache: "no-store",
        signal: controller.signal,
      },
    );
  });
  it("reads live teams, project scope, detail and summary using the browser session", async () => {
    const transport = vi
      .fn<typeof fetch>()
      .mockImplementation(async () =>
        Response.json({ teams: [], projects: [], id: "project/a", teamsCount: 0 }),
      );
    const client = createProductClient(transport);
    await client.teams();
    await client.projects({ teamId: "team/a" });
    await client.project("project/a");
    await client.summary();
    expect(transport.mock.calls.map(([path]) => path)).toEqual([
      "/api/workbench/teams",
      "/api/workbench/projects?teamId=team%2Fa",
      "/api/workbench/projects/project%2Fa",
      "/api/workbench/summary",
    ]);
    for (const [, options] of transport.mock.calls) {
      expect(options).toMatchObject({ credentials: "same-origin", cache: "no-store" });
    }
  });

  it.each([403, 404])(
    "propagates a delete HTTP %s through the standard error parser",
    async (status) => {
      const error = { code: "delete_rejected", message: "Cannot delete project" };
      const transport = vi
        .fn<typeof fetch>()
        .mockResolvedValue(Response.json({ error }, { status }));
      await expect(createProductClient(transport).deleteProject("project/a")).rejects.toMatchObject(
        {
          ...error,
          status,
        },
      );
      expect(transport).toHaveBeenCalledExactlyOnceWith("/api/workbench/projects/project%2Fa", {
        method: "DELETE",
        credentials: "same-origin",
        cache: "no-store",
      });
    },
  );

  it("creates with a stable request ID and edits nullable team and directory without an actor payload", async () => {
    const transport = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => Response.json({ id: "project-a" }));
    const client = createProductClient(transport);
    await client.createProject({
      requestId: "request-a",
      name: "研究",
      teamId: null,
      workDirectory: null,
    });
    await client.updateProject("project/a", {
      name: "新名称",
      teamId: "team-a",
      workDirectory: "/work/research",
    });
    expect(transport.mock.calls).toMatchObject([
      [
        "/api/workbench/projects",
        {
          method: "POST",
          body: JSON.stringify({
            requestId: "request-a",
            name: "研究",
            teamId: null,
            workDirectory: null,
          }),
        },
      ],
      [
        "/api/workbench/projects/project%2Fa",
        {
          method: "PUT",
          body: JSON.stringify({
            name: "新名称",
            teamId: "team-a",
            workDirectory: "/work/research",
          }),
        },
      ],
    ]);
  });
});
